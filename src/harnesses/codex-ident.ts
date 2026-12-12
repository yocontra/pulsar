import { stat } from "node:fs/promises";
import { basename } from "node:path";
import { gitInfoAsync } from "../git.ts";
import { execLsof, processTable } from "../processes.ts";
import { autoTags, isAutoTag } from "../tags.ts";
import type { Registration } from "../types.ts";
import { BoundedMap, headAsync, parseJsonSafe } from "../util.ts";
import { CODEX_THREAD_ID } from "./codex-spawn.ts";
import type { HarnessIdent } from "./types.ts";

export { CODEX_THREAD_ID } from "./codex-spawn.ts";

/** Whether the shared Codex app-server still holds this thread; null when it cannot say. */
export async function codexThreadLoaded(
	threadId: string,
): Promise<boolean | null> {
	if (!CODEX_THREAD_ID.test(threadId)) return null;
	const { codexControlReady, codexRpc } = await import("./codex-rpc.ts");
	if (!(await codexControlReady())) return null;
	try {
		const [r] = (await codexRpc(
			[["thread/read", { threadId, includeTurns: false }]],
			{ experimental: true, timeoutMs: 2500 },
		)) as [{ thread?: { id?: string; status?: { type?: string } } }];
		const type = r?.thread?.id === threadId ? r.thread.status?.type : null;
		return type ? type !== "notLoaded" : null;
	} catch {
		return null;
	}
}

export function codexToolThreadId(meta: Record<string, unknown> | undefined) {
	const value = meta?.threadId;
	return typeof value === "string" && CODEX_THREAD_ID.test(value)
		? value
		: null;
}

export async function codexThreadIds(
	pid: number,
	cwd: string | null,
): Promise<string[]> {
	const r = await execLsof(["-p", String(pid), "-Fn"], {
		lane: "user",
		timeoutMs: 3000,
	});
	if (!r.ok) return [];
	const out = r.stdout;
	const candidates: Array<{ id: string; cwdMatch: boolean; mtime: number }> =
		[];
	for (const line of out.split("\n")) {
		if (!line.startsWith("n") || !/rollout-.*\.jsonl$/.test(line)) continue;
		const file = line.slice(1);
		const id =
			/([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})\.jsonl$/.exec(
				file,
			)?.[1];
		if (!id) continue;
		try {
			const head = await headAsync(file, 8192);
			if (head.includes("parent_thread_id")) continue;
			const firstLine = head.split("\n", 1)[0] ?? "";
			const parsed = parseJsonSafe<{
				cwd?: unknown;
				payload?: { cwd?: unknown };
			}>(firstLine);
			const jsonCwd =
				typeof parsed?.payload?.cwd === "string"
					? parsed.payload.cwd
					: typeof parsed?.cwd === "string"
						? parsed.cwd
						: null;
			const recorded = jsonCwd ?? /"cwd":"([^"]+)"/.exec(head)?.[1] ?? null;
			if (recorded) codexThreadCwds.set(id, recorded);
			candidates.push({
				id,
				cwdMatch: !!cwd && recorded === cwd,
				mtime: (await stat(file)).mtimeMs,
			});
		} catch {}
	}
	return candidates
		.sort(
			(a, b) => Number(b.cwdMatch) - Number(a.cwdMatch) || b.mtime - a.mtime,
		)
		.map((c) => c.id);
}

const codexThreadCwds = new BoundedMap<string, string>(500);

function codexThreadCwd(threadId: string): string | null {
	return codexThreadCwds.get(threadId) ?? null;
}

async function codexThreadId(
	pid: number,
	cwd: string | null,
	exclude: ReadonlySet<string> = new Set(),
): Promise<string | null> {
	return (
		(await codexThreadIds(pid, cwd)).find((id) => !exclude.has(id)) ?? null
	);
}

async function adoptCodexThread(reg: Registration, threadId: string | null) {
	reg.sessionId = threadId;
	const cwd = threadId ? codexThreadCwd(threadId) : null;
	if (!cwd || cwd === reg.cwd) return;
	reg.cwd = cwd;
	const git = await gitInfoAsync(cwd, { lane: "user" });
	reg.project = git.project;
	reg.branch = git.branch;
	reg.tags = [
		...autoTags(reg.harness, git),
		...reg.tags.filter((t) => !isAutoTag(t)),
	];
}

export const codexIdent = {
	id: "codex",
	label: "Codex",

	matchProcess(args) {
		const exe = basename(args.split(/\s+/)[0] ?? "").toLowerCase();
		return exe === "codex" || exe === "codex-exec-server";
	},

	async identify({ pid, cwd, sessionId, env }) {
		const id =
			sessionId ??
			env.CODEX_THREAD_ID ??
			env.CODEX_SESSION_ID ??
			(pid ? await codexThreadId(pid, cwd) : null);
		const appServer = pid
			? /\bapp-server\b/.test((await processTable()).get(pid)?.args ?? "")
			: false;
		if (id) return { sessionId: id, cwd: codexThreadCwd(id) ?? cwd };
		return appServer ? { sessionId: id, cwd: null } : { sessionId: id };
	},

	lateSession: {
		find: async (reg, exclude) =>
			reg.pid ? codexThreadId(reg.pid, reg.cwd, exclude) : null,
		adopt: adoptCodexThread,
	},
} satisfies HarnessIdent;
