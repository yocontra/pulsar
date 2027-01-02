import { access } from "node:fs/promises";
import { dirname, isAbsolute, join } from "node:path";
import { DaemonClient } from "../client.ts";
import { exec } from "../exec.ts";
import { pidAlive, processStart } from "../processes.ts";
import { PROTOCOL_VERSION, type Registration } from "../types.ts";
import { antigravityChildOf } from "./antigravity-children.ts";
import {
	ANTIGRAVITY_SESSION_ID,
	antigravityConversations,
	antigravityPresenceOwners,
	antigravityProcess,
	findAntigravityClient,
	nativeAntigravityPid,
	nativeAntigravityProcess,
} from "./antigravity-ident.ts";
import { identForProcess } from "./ident.ts";

export type NativeBinding = {
	pid: number;
	birth: string;
	sessionId: string;
	rootSessionId?: string;
	cwd: string;
};

export async function antigravityParent(): Promise<number | null> {
	let pid = process.ppid;
	const deadline = Date.now() + 3_000;
	for (let depth = 0; pid > 1 && depth < 16; depth++) {
		const remaining = deadline - Date.now();
		if (remaining <= 0) break;
		const r = await exec(
			process.platform === "darwin" ? "/bin/ps" : "ps",
			["-p", String(pid), "-o", "ppid=,args="],
			{ timeoutMs: remaining, maxBuffer: 128 * 1024, lane: "user" },
		);
		const row = r.ok && /^\s*(\d+)\s+(.+)$/.exec(r.stdout.trim());
		if (!row) break;
		if (nativeAntigravityProcess(row[2]!)) return pid;
		if (identForProcess(row[2]!)) break;
		pid = Number(row[1]);
	}
	return null;
}

export function antigravityCliRegistration(
	b: NativeBinding,
	role: "cli" | "wake" = "cli",
	capabilities?: string[],
): Registration {
	return {
		harness: "antigravity",
		role,
		...(capabilities ? { capabilities } : {}),
		...(b.rootSessionId && {
			meta: {
				nativeRootSessionId: b.rootSessionId,
				...(role === "wake" ? { nativeWakeBirth: b.birth } : {}),
			},
		}),
		pid: b.pid,
		sessionId: b.sessionId,
		cwd: b.cwd,
		project: null,
		branch: null,
		tags: [],
	};
}

export function antigravityRootMismatch(
	rootConversationId: unknown,
	conversationId: string,
	binding: NativeBinding | null,
): boolean {
	return Boolean(
		typeof rootConversationId === "string" &&
			rootConversationId &&
			rootConversationId !== conversationId &&
			binding?.rootSessionId &&
			binding.rootSessionId !== rootConversationId,
	);
}

export function validHookSession(sessionId: string) {
	return (
		ANTIGRAVITY_SESSION_ID.test(sessionId) &&
		(!process.env.ANTIGRAVITY_CONVERSATION_ID ||
			process.env.ANTIGRAVITY_CONVERSATION_ID === sessionId)
	);
}

export async function antigravityBinding(
	sessionId: string,
	parent?: number | null,
): Promise<NativeBinding | null> {
	if (!validHookSession(sessionId)) return null;
	let pid = parent === undefined ? await antigravityParent() : parent;
	const owns = (root: string) =>
		root === sessionId ||
		antigravityChildOf(antigravityConversations(), root, sessionId);
	if (!pid) {
		if (process.env.ANTIGRAVITY_CONVERSATION_ID !== sessionId) return null;
		const owners = await antigravityPresenceOwners(exec, [], "user");
		const matches = [...owners].filter(([, o]) => owns(o.sessionId));
		if (matches.length === 1 && (await nativeAntigravityPid(matches[0]![0]))) {
			pid = matches[0]![0];
		} else {
			const client = await findAntigravityClient(sessionId, owns);
			if (!client) return null;
			const birth = await processStart(client.pid);
			if (!birth) return null;
			return {
				pid: client.pid,
				birth,
				sessionId,
				cwd: client.cwd,
				...(client.sessionId !== sessionId && owns(client.sessionId)
					? { rootSessionId: client.sessionId }
					: {}),
			};
		}
	}
	const [presence, birth] = await Promise.all([
		antigravityProcess(pid, true, "user"),
		processStart(pid),
	]);
	const actual = presence.sessionId
		? presence
		: await antigravityProcess(pid, false, "user");
	if (!actual.sessionId || !actual.cwd || !birth) return null;
	if (owns(actual.sessionId)) {
		return {
			pid,
			birth,
			sessionId,
			cwd: actual.cwd,
			...(actual.sessionId !== sessionId
				? { rootSessionId: actual.sessionId }
				: {}),
		};
	}
	if (
		antigravityChildOf(antigravityConversations(), sessionId, actual.sessionId)
	)
		return { pid, birth, sessionId, cwd: actual.cwd };
	return null;
}

const RPC_REFUSED =
	/^rpc error: code = (?:InvalidArgument|NotFound|PermissionDenied|Unauthenticated|Unimplemented|FailedPrecondition) desc = /;

async function antigravityAgentApi(args: string[], expectedRoot?: string) {
	const bin = process.env.ANTIGRAVITY_AGENTAPI_EXE;
	const native = bin && isAbsolute(bin);
	const installed = join(
		dirname(antigravityConversations()),
		"bin",
		"agentapi",
	);
	const cmd = native
		? bin
		: await access(installed).then(
				() => installed,
				() => "agentapi",
			);
	const r = await exec(cmd, native ? ["agentapi", ...args] : args, {
		timeoutMs: 8000,
		maxBuffer: 512 * 1024,
		lane: "user",
	});
	const unknown = args[0] === "send-message" ? null : false;
	if (!r.stdout.trim()) return unknown;
	try {
		const reply = JSON.parse(r.stdout);
		if (reply?.error)
			return typeof reply.error === "string" && RPC_REFUSED.test(reply.error)
				? false
				: unknown;
		if (!r.ok) return unknown;
		if (args[0] === "send-message") {
			const s = reply?.response?.sendMessage;
			return s?.recipientId === args[1] &&
				(s.content === undefined || s.content === args[2])
				? true
				: null;
		}
		const m = reply?.response?.conversationMetadata?.metadata;
		return (
			!!m &&
			typeof m === "object" &&
			!Array.isArray(m) &&
			Object.keys(m).length > 0 &&
			(m.conversationId === undefined || m.conversationId === args[1]) &&
			(expectedRoot === undefined || m.rootConversationId === expectedRoot)
		);
	} catch {
		return unknown;
	}
}

async function connectAntigravityRelay(
	client: DaemonClient,
	b: NativeBinding,
	current: () => Promise<boolean>,
) {
	if (
		!(await current()) ||
		!(await antigravityAgentApi(
			["get-conversation-metadata", b.sessionId],
			b.rootSessionId,
		))
	)
		throw new Error("Antigravity could not verify this native conversation.");
	await client.connect(true);
	try {
		const reg = antigravityCliRegistration(
			b,
			"wake",
			b.rootSessionId ? [] : ["wake-children"],
		);
		const reply = await client.call<{
			nativeWake?: boolean;
			agent?: { id: string };
		}>("hello", { protocol: PROTOCOL_VERSION, registration: reg });
		const childId =
			b.rootSessionId && `antigravity:${b.rootSessionId}/sub:${b.sessionId}`;
		if (!reply.nativeWake || (childId && reply.agent?.id !== childId))
			throw new Error(
				"The daemon did not bind this Antigravity wake conversation.",
			);
	} catch (err) {
		client.close();
		throw err;
	}
}

function handleAntigravityWake(
	client: DaemonClient,
	b: NativeBinding,
	current: () => Promise<boolean>,
) {
	const attempts = new Map<string, Promise<boolean | null>>();
	client.on("wake", async (event) => {
		const req = event as {
			requestId: string;
			messageId: string;
			attempt: number;
			sessionId: string;
			text: string;
		};
		let ok: boolean | null = false;
		if (
			typeof req.sessionId === "string" &&
			typeof req.text === "string" &&
			(req.sessionId === b.sessionId ||
				(!b.rootSessionId &&
					antigravityChildOf(
						antigravityConversations(),
						b.sessionId,
						req.sessionId,
					)))
		) {
			const key = JSON.stringify([req.sessionId, req.messageId, req.attempt]);
			let send = attempts.get(key);
			if (!send) {
				send = current()
					.catch(() => false)
					.then(
						(ok) =>
							ok &&
							antigravityAgentApi(["send-message", req.sessionId, req.text]),
					)
					.catch(() => null);
				attempts.set(key, send);
			}
			ok = await send;
			if (ok === false) attempts.delete(key);
			if (attempts.size > 1000) attempts.delete(attempts.keys().next().value!);
		}
		await client
			.call("wake_result", {
				requestId: req.requestId,
				ok: ok === true,
				uncertain: ok === null,
			})
			.catch(() => {});
	});
}

export function sameProcessBirth(a: string, b: string): boolean {
	if (a === b) return true;
	const parse = (s: string) => {
		const t = s.trim();
		if (!t) return NaN;
		const hasTz = /(?:Z|[+-]\d{2}:?\d{2}|\b(?:UTC|GMT)\b)$/i.test(t);
		const d = Date.parse(hasTz ? t : `${t} UTC`);
		return Number.isFinite(d) ? d : Date.parse(t);
	};
	const ta = parse(a);
	const tb = parse(b);
	return (
		Number.isFinite(ta) && Number.isFinite(tb) && Math.abs(ta - tb) <= 5_000
	);
}

export async function serveAntigravityWake(
	b: NativeBinding,
	onReady?: (ok: boolean, error?: string) => void,
) {
	const client = new DaemonClient();
	const root = b.rootSessionId ?? b.sessionId;
	if (
		b.rootSessionId &&
		process.env.ANTIGRAVITY_CONVERSATION_ID !== b.sessionId
	) {
		onReady?.(true);
		return;
	}
	let cached: { at: number; status: "active" | "unavailable" } | null = null;
	let goneStreak = 0;
	let unavailableStreak = 0;
	let pendingState: Promise<"active" | "gone" | "unavailable"> | null = null;
	const fail = (status: "gone" | "unavailable") => {
		if (status === "gone") cached = null;
		else {
			goneStreak = 0;
			cached = { at: Date.now(), status };
		}
		return status;
	};
	const probe = async (): Promise<"active" | "gone" | "unavailable"> => {
		if (!pidAlive(b.pid)) return fail("gone");
		if (cached && Date.now() - cached.at < 5000) return cached.status;
		const birth = await processStart(b.pid);
		if (!birth) return fail("unavailable");
		if (!sameProcessBirth(birth, b.birth)) return fail("gone");
		const primary = await antigravityProcess(b.pid, true);
		const { sessionId } = primary.sessionId
			? primary
			: await antigravityProcess(b.pid, false);
		if (!sessionId) return fail("unavailable");
		if (
			sessionId !== root &&
			!antigravityChildOf(antigravityConversations(), root, sessionId)
		) {
			cached = null;
			return ++goneStreak >= 3 ? "gone" : "unavailable";
		}
		goneStreak = 0;
		cached = { at: Date.now(), status: "active" };
		return "active";
	};
	const state = async () => {
		if (!pidAlive(b.pid)) {
			cached = null;
			return "gone";
		}
		pendingState ??= probe().finally(() => {
			pendingState = null;
		});
		const status = await pendingState;
		if (status !== "active") return status;
		return b.rootSessionId &&
			!antigravityChildOf(antigravityConversations(), root, b.sessionId)
			? "gone"
			: "active";
	};
	const current = async () => (await state()) === "active";
	handleAntigravityWake(client, b, current);
	const connect = () => connectAntigravityRelay(client, b, current);
	try {
		await connect();
		onReady?.(true);
	} catch (err) {
		if (
			!b.rootSessionId ||
			(err as { code?: string }).code !== "native_wake_parent_pending"
		) {
			onReady?.(false, err instanceof Error ? err.message : String(err));
			throw err;
		}
		onReady?.(true);
	}
	let checking = false;
	setInterval(async () => {
		if (checking) return;
		checking = true;
		try {
			const s = await state();
			if (s === "gone") process.exit(0);
			if (s === "unavailable") {
				if (++unavailableStreak >= 3) client.close();
			} else {
				unavailableStreak = 0;
				if (!client.connected) await connect();
			}
		} catch (err) {
			if ((err as { code?: string }).code === "native_wake_bound")
				process.exit(0);
		} finally {
			checking = false;
		}
	}, 10_000);
}
