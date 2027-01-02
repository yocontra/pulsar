import { randomBytes, randomUUID } from "node:crypto";
import { mkdir, readFile, stat, writeFile } from "node:fs/promises";
import { homedir } from "node:os";
import { dirname, join } from "node:path";
import { configDir as claudeDir } from "../harnesses/claude-ident.ts";
import { historyBase } from "../harnesses/codex.ts";
import { codexHome } from "../harnesses/codex-rpc.ts";
import { piAgentDir } from "../harnesses/pi-paths.ts";
import { formatOf } from "./harnesses.ts";
import { portable } from "./portable.ts";
import { activeContext } from "./source.ts";
import { type Format, fromCommon, toCommon } from "./txcript.ts";

/** A V8 string cannot be longer, and no model reads that much. */
const MAX_BYTES = 400 * 1024 * 1024;

/** Time-ordered, as Codex, pi and omp make their own session ids. */
function uuid7(now: number): string {
	const hex = now.toString(16).padStart(12, "0");
	const r = randomBytes(10);
	r[0] = (r[0]! & 0x0f) | 0x70;
	r[2] = (r[2]! & 0x3f) | 0x80;
	const t = r.toString("hex");
	return `${hex.slice(0, 8)}-${hex.slice(8)}-${t.slice(0, 4)}-${t.slice(4, 8)}-${t.slice(8)}`;
}

async function codexProvider(): Promise<string> {
	const text = await readFile(join(codexHome(), "config.toml"), "utf8").catch(
		() => "",
	);
	const top = text.split(/^\s*\[/m, 1)[0]!;
	return (
		/^\s*model_provider\s*=\s*["']([^"']+)["']/m.exec(top)?.[1] ?? "openai"
	);
}

/** The model of a new pi or omp session: these resume with the last one used. */
async function piModel(
	harness: "pi" | "omp",
	agentDir: string,
): Promise<{ provider: string; model: string } | null> {
	const read = (name: string) =>
		readFile(join(agentDir, name), "utf8").catch(() => "");
	if (harness === "pi") {
		try {
			const s = JSON.parse(await read("settings.json"));
			if (s.defaultProvider && s.defaultModel)
				return { provider: s.defaultProvider, model: s.defaultModel };
		} catch {}
		return null;
	}
	const name =
		/^modelRoles:\s*(?:\{[^}\n]*?|(?:\n[ \t]+[^\n]*)*?\n[ \t]+)\bdefault:\s*["']?([^\s"',}]+)/m.exec(
			await read("config.yml"),
		)?.[1];
	const slash = name?.indexOf("/") ?? -1;
	return slash > 0
		? { provider: name!.slice(0, slash), model: name!.slice(slash + 1) }
		: null;
}

export interface Conversion {
	sessionId: string;
	file: string;
	messages: number;
}

/**
 * Converts the native session in `file` to a new native session of `to` that
 * works in `cwd`. It never changes the source.
 */
/** The session file, after the older files that a Codex thread continues. */
async function readSource(file: string, from: Format): Promise<string> {
	const parts: string[] = [];
	const seen = new Set<string>();
	let left = MAX_BYTES;
	let at: { path: string; end: number } | null = { path: file, end: Infinity };
	while (at && !seen.has(at.path)) {
		seen.add(at.path);
		const size = Math.min((await stat(at.path)).size, at.end);
		left -= size;
		if (left < 0) throw new Error("The conversation is too large to convert");
		const text = (await readFile(at.path)).subarray(0, size).toString("utf8");
		parts.unshift(text);
		const id: unknown =
			from === "codex"
				? JSON.parse(text.split("\n", 1)[0] || "{}").payload?.id
				: null;
		at = typeof id === "string" ? await historyBase(at.path, id) : null;
	}
	return parts.join("\n");
}

export async function convertSession(opts: {
	from: string;
	to: string;
	file: string;
	cwd: string;
	title?: string;
	branch?: string | null;
}): Promise<Conversion> {
	const from = formatOf(opts.from);
	const to = formatOf(opts.to);
	if (!from || !to)
		throw new Error(`Cannot convert from ${opts.from} to ${opts.to}`);
	const active = activeContext(await readSource(opts.file, from), from);
	const common = toCommon(active.text, from);
	const messages = portable(common, to, active.images);
	if (!messages.length) throw new Error("The conversation has no messages");

	const now = new Date();
	const sessionId = to === "claude_code" ? randomUUID() : uuid7(now.getTime());
	const timestamp = now.toISOString();
	let text = fromCommon(
		{
			meta: {
				id: sessionId,
				timestamp,
				cwd: opts.cwd,
				...(opts.branch ? { git_branch: opts.branch } : {}),
				...(opts.title ? { title: opts.title } : {}),
			},
			messages,
		},
		to,
	);

	let file: string;
	if (to === "claude_code")
		file = join(
			claudeDir(),
			"projects",
			opts.cwd.replace(/[^A-Za-z0-9]/g, "-"),
			`${sessionId}.jsonl`,
		);
	else {
		const stamp = timestamp.replace(/[:.]/g, "-");
		if (to === "codex") {
			text = await codexRows(text);
			const pad = (v: number) => String(v).padStart(2, "0");
			file = join(
				codexHome(),
				"sessions",
				String(now.getFullYear()),
				pad(now.getMonth() + 1),
				pad(now.getDate()),
				`rollout-${stamp.slice(0, 19)}-${sessionId}.jsonl`,
			);
		} else {
			const harness = opts.to === "pi" ? "pi" : "omp";
			const agentDir = piAgentDir(harness, process.env.HOME || homedir());
			text = piRows(text, await piModel(harness, agentDir));
			file = join(
				agentDir,
				"sessions",
				`--${opts.cwd.replace(/^[/\\]/, "").replace(/[/\\:]/g, "-")}--`,
				`${stamp}_${sessionId}.jsonl`,
			);
		}
	}
	await mkdir(dirname(file), { recursive: true, mode: 0o700 });
	await writeFile(file, text.endsWith("\n") ? text : `${text}\n`, {
		flag: "wx",
		mode: 0o600,
	});
	return { sessionId, file, messages: messages.length };
}

function piRows(
	text: string,
	model: { provider: string; model: string } | null,
): string {
	if (!model) return text;
	return text
		.split("\n")
		.filter(Boolean)
		.map((line) => {
			const row = JSON.parse(line);
			if (row.message?.role === "assistant") Object.assign(row.message, model);
			return JSON.stringify(row);
		})
		.join("\n");
}

/** Codex resumes a session only with the provider that it is configured for. */
async function codexRows(text: string): Promise<string> {
	const provider = await codexProvider();
	const out: string[] = [];
	for (const line of text.split("\n")) {
		if (!line) continue;
		const row = JSON.parse(line);
		// Without the model and limits of a real turn, this row is not valid.
		if (row.type === "turn_context") continue;
		if (row.type === "session_meta") row.payload.model_provider = provider;
		out.push(JSON.stringify(row));
	}
	return out.join("\n");
}
