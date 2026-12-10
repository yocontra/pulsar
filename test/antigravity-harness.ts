import { type ChildProcess, spawn } from "node:child_process";
import { once } from "node:events";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { createInterface } from "node:readline";

const CLI = join(import.meta.dir, "../src/cli.ts");

/** Encodes a non-negative integer as a protobuf base-128 varint byte array. */
export function varint(n: number): number[] {
	return n < 128 ? [n] : [(n & 127) | 128, ...varint(Math.floor(n / 128))];
}

/** Encodes a protobuf varint field (`wireType = 0`). */
export function pbNum(id: number, n: number): number[] {
	return [...varint(id * 8), ...varint(n)];
}

/** Encodes a length-delimited protobuf field (`wireType = 2`) as `number[]`. */
export function pbField(id: number, v: string | number[]): number[] {
	const bytes = typeof v === "string" ? [...Buffer.from(v)] : v;
	return [...varint(id * 8 + 2), ...varint(bytes.length), ...bytes];
}

/** Encodes a length-delimited protobuf field (`wireType = 2`) as a `Buffer`. */
export function pbBytes(key: number, val: string | Buffer): Buffer {
	const bytes = Buffer.from(val);
	return Buffer.concat([
		Buffer.from([...varint(8 * key + 2), ...varint(bytes.length)]),
		bytes,
	]);
}

/** Creates an executable fake `agentapi` script that records calls to `WAKE_FIXTURE_CALLS`. */
export function writeFakeAgentapi(
	dir: string,
	filename = "agentapi-fixture.js",
) {
	const helper = join(dir, filename);
	writeFileSync(
		helper,
		`#!${process.execPath}
const fs = require("node:fs");
const [command, operation, recipient, text] = process.argv.slice(2);
if (process.env.WAKE_FIXTURE_CALLS) {
	fs.appendFileSync(process.env.WAKE_FIXTURE_CALLS, JSON.stringify(process.argv.slice(2)) + "\\n");
}
if (command !== "agentapi") process.exit(1);
if (operation === "get-conversation-metadata") {
	const metadata = process.env.EMPTY_METADATA ? null : {conversationId: recipient};
	console.log(JSON.stringify({response: {conversationMetadata: {metadata}}}));
} else {
	if (text.includes("REJECT_FIXTURE")) {console.log(JSON.stringify({error: "rpc error: code = PermissionDenied desc = fixture"})); process.exit(1);}
	if (text.includes("LOST_REPLY")) {console.log(JSON.stringify({error: "rpc error: code = Unavailable desc = fixture"})); process.exit(1);}
	const recipientId = text.includes("WRONG_RESPONSE") ? "different" : recipient;
	console.log(JSON.stringify({response: {sendMessage: {recipientId, content: text}}}));
}
`,
		{ mode: 0o700 },
	);
	return helper;
}

/** Ensures the Antigravity presence directory exists and returns `<sessionId>.lock`. */
export function agyLockPath(home: string, sessionId: string) {
	const dir = join(home, ".gemini", "antigravity-cli", "presence");
	mkdirSync(dir, { recursive: true });
	return join(dir, `${sessionId}.lock`);
}

/** Spawns a minimal `agy`-named child holding open `lockFile` (and optional `openRead`), with optional interactive hook bridge. */
export async function spawnAgyLockHolder(
	cwd: string,
	lockFile: string,
	opts: {
		interactive?: boolean;
		openRead?: string;
		env?: NodeJS.ProcessEnv;
	} = {},
) {
	const openPrefix = opts.openRead
		? "require('node:fs').openSync(process.argv.at(-2),'r');"
		: "";
	const code = opts.interactive
		? `const fs = require("node:fs"), { spawnSync } = require("node:child_process");
		const lockFd = fs.openSync(process.argv.at(-1), "w");
		const rl = require("node:readline").createInterface({ input: process.stdin });
		console.log("ready");
		rl.on("line", line => {
			if (line === "release") { fs.closeSync(lockFd); console.log("released"); return; }
			const proc = spawnSync(process.execPath, [process.env.HOOK_FIXTURE_CLI, "hook", "antigravity-session"], { input: line, encoding: "utf8" });
			console.log(proc.status === 0 ? proc.stdout.trim() : JSON.stringify({ error: proc.stderr }));
		});`
		: `${openPrefix}require('node:fs').openSync(process.argv.at(-1),'w');process.stdin.resume();process.stdout.write('ready')`;

	const argv = opts.openRead
		? ["-e", code, opts.openRead, lockFile]
		: ["-e", code, lockFile];
	const host: ChildProcess = spawn(process.execPath, argv, {
		argv0: "agy",
		cwd,
		stdio: ["pipe", "pipe", opts.interactive ? "inherit" : "ignore"],
		...(opts.env
			? { env: opts.env }
			: opts.interactive
				? {
						env: {
							...process.env,
							HOOK_FIXTURE_SIDE: "hook",
							HOOK_FIXTURE_CLI: CLI,
							ANTIGRAVITY_CONVERSATION_ID: "",
							ANTIGRAVITY_LS_ADDRESS: "",
						},
					}
				: {}),
	});

	if (opts.interactive) {
		const lines = createInterface({ input: host.stdout! })[
			Symbol.asyncIterator
		]();
		const first = (await lines.next()).value;
		if (first !== "ready") throw new Error(`Expected ready, got ${first}`);
		return {
			host,
			pid: host.pid!,
			exit: once(host, "close"),
			sendLine: async (line: string | Record<string, unknown>) => {
				host.stdin!.write(
					`${typeof line === "string" ? line : JSON.stringify(line)}\n`,
				);
				const raw = (await lines.next()).value!;
				return raw === "released" ? raw : JSON.parse(raw);
			},
			close: () => host.kill(),
		};
	}

	await once(host.stdout!, "data");
	return {
		host,
		pid: host.pid!,
		exit: once(host, "close"),
		sendLine: async () => {
			throw new Error("spawnAgyLockHolder not started in interactive mode");
		},
		close: () => host.kill(),
	};
}

/** Runs `cli hook antigravity-session` wrapped so `antigravityParent()` stops before outer `agy`. */
export async function runAgyHook(opts: {
	env: NodeJS.ProcessEnv;
	payload: Record<string, unknown>;
	timeoutMs?: number;
}) {
	const proc = spawn(
		process.execPath,
		[
			"-e",
			"const { spawnSync } = require('node:child_process'); const r = spawnSync(process.execPath, process.argv.slice(1), { stdio: 'inherit' }); process.exit(r.status ?? 1);",
			CLI,
			"hook",
			"antigravity-session",
		],
		{
			argv0: "claude",
			env: opts.env,
			stdio: ["pipe", "pipe", "pipe"],
			timeout: opts.timeoutMs ?? 10_000,
		},
	);
	let stdout = "",
		stderr = "";
	proc.stdout.on("data", (chunk) => (stdout += chunk));
	proc.stderr.on("data", (chunk) => (stderr += chunk));
	const finished = once(proc, "close");
	proc.stdin.end(JSON.stringify(opts.payload));
	const [code, signal] = await finished;
	if (code !== 0) {
		throw new Error(
			`${String(opts.payload.hookEventName ?? "hook")} exited with ${signal ?? code}. ${stderr.trim()}`.trim(),
		);
	}
	return stdout === "" ? null : JSON.parse(stdout);
}
