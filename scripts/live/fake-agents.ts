import { appendFileSync, mkdirSync, writeFileSync } from "node:fs";
import { connect } from "node:net";
import { homedir, tmpdir } from "node:os";
import { join, resolve } from "node:path";

const N = Number(process.argv[2] ?? 6);
const STATE = process.env.PULSAR_HOME ?? "";
const realState = join(homedir(), ".local", "state", "pulsar");
if (!STATE || resolve(STATE) === resolve(realState)) {
	console.error(`set PULSAR_HOME to a test state folder (not ${realState})`);
	process.exit(2);
}
if (
	process.platform === "darwin" &&
	!["/private/tmp", "/tmp", resolve(tmpdir())].some((p) =>
		resolve(homedir()).startsWith(p),
	)
) {
	console.error("set HOME to a temp folder on macOS");
	process.exit(2);
}

const SOCKET = join(STATE, "bus.sock");
function connectClient(path: string) {
	const sock = connect(path);
	let buf = "";
	let next = 1;
	const pending = new Map<number, [(v: unknown) => void, (e: Error) => void]>();
	const handlers = new Map<string, (data: unknown) => void>();
	sock.setEncoding("utf8");
	sock.on("data", (chunk: string) => {
		buf += chunk;
		for (let nl = buf.indexOf("\n"); nl !== -1; nl = buf.indexOf("\n")) {
			const line = buf.slice(0, nl);
			buf = buf.slice(nl + 1);
			if (!line.trim()) continue;
			const f = JSON.parse(line);
			if (f.event) handlers.get(f.event)?.(f.data);
			else if (f.id !== undefined) {
				const p = pending.get(f.id);
				pending.delete(f.id);
				if (f.error) p?.[1](new Error(`${f.error.code}: ${f.error.message}`));
				else p?.[0](f.result);
			}
		}
	});
	sock.on("error", (e) => {
		console.error(`socket error: ${e.message} (${path})`);
		process.exit(1);
	});
	return {
		call: <T>(method: string, params: unknown = {}): Promise<T> => {
			const id = next++;
			sock.write(`${JSON.stringify({ id, method, params })}\n`);
			return new Promise((ok, fail) =>
				pending.set(id, [ok as (v: unknown) => void, fail]),
			);
		},
		on: (event: string, fn: (data: unknown) => void) => handlers.set(event, fn),
		close: () => sock.end(),
	};
}

const FIXER_SESSION = "0000aaaa-1111-4222-8333-444455556666";
const specs: [string, string, string, string, string?, string?, string?][] = [
	["fixer", "claude", "demo", "fix-1378", "mcp", FIXER_SESSION, "/work/demo"],
	["reviewer", "pi", "demo", "main", "extension"],
	["docs-writer", "omp", "demo", "docs"],
	["api-1", "codex", "api", "feat/billing"],
	["api-2", "opencode", "api", "main"],
	["infra", "copilot", "infra", "main"],
];
for (let i = specs.length; i < N; i++)
	specs.push([
		`extra-${i}`,
		["codex", "pi", "omp"][i % 3]!,
		["api", "demo", "infra"][i % 3]!,
		`task-${i}`,
	]);

const claudeDir = join(
	process.env.CLAUDE_CONFIG_DIR ?? join(homedir(), ".claude"),
	"projects",
	"-work-demo",
);
mkdirSync(claudeDir, { recursive: true });
const transcript = join(claudeDir, `${FIXER_SESSION}.jsonl`);
const ts = (s: number) =>
	new Date(Date.now() - 600_000 + s * 1000).toISOString();
const entry = (type: string, uuid: string, s: number, message: unknown) =>
	JSON.stringify({ type, uuid, timestamp: ts(s), message });
const asst = (id: string, content: unknown) => ({
	id,
	role: "assistant",
	model: "claude-fable-5-2",
	content,
});
writeFileSync(
	transcript,
	`${[
		entry("user", "u-1", 0, {
			role: "user",
			content: "Fix the token refresh race in src/auth/session.ts",
		}),
		entry(
			"assistant",
			"a-1",
			1,
			asst("msg_1", [
				{
					type: "text",
					text: "Two requests refresh at once; I'll put refresh() behind a lock.",
				},
			]),
		),
		entry(
			"assistant",
			"a-2",
			2,
			asst("msg_2", [
				{
					type: "tool_use",
					id: "toolu_1",
					name: "Edit",
					input: {
						file_path: "/work/demo/src/auth/session.ts",
						old_string: "refresh()",
						new_string: "await lock.run(() => refresh())",
					},
				},
			]),
		),
		entry("user", "u-2", 3, {
			role: "user",
			content: [
				{
					type: "tool_result",
					tool_use_id: "toolu_1",
					content: "The file has been updated.",
				},
			],
		}),
	].join("\n")}\n`,
);
let tick = 0;
setInterval(() => {
	tick++;
	appendFileSync(
		transcript,
		`${entry("assistant", `live-${tick}`, 600, asst(`msg_live_${tick}`, [{ type: "text", text: `live line ${tick}: still on the refresh race` }]))}\n`,
	);
}, 5000).unref();

const clients: ReturnType<typeof connectClient>[] = [];
const only = process.env.FAKE_NAMES?.split(",").filter(Boolean);
const selected = only ? specs.filter((x) => only.includes(x[0])) : specs;
for (const [
	name,
	harness,
	project,
	branch,
	role = "mcp",
	sid,
	cwd,
] of selected) {
	const c = connectClient(SOCKET);
	clients.push(c);
	const r = await c.call<{ agent: { id: string } }>("hello", {
		protocol: 1,
		registration: {
			harness,
			sessionId: sid ?? `${name}-${process.pid}`,
			pid: null,
			cwd: cwd ?? `/work/${project}`,
			project,
			branch,
			tags: [
				`harness:${harness}`,
				`project:${project}`,
				`branch:${branch}`,
				"live-test",
			],
			name,
			role,
		},
	});
	console.log(`registered ${name} (${r.agent.id})`);
	if (name === "fixer") {
		await c.call("set_status", { status: "busy" });
		await c.call("set_identity", {
			activity: "fixing the refresh race (#1378)",
		});
	}
	if (name === "reviewer") {
		let busy = true;
		await c.call("set_status", { status: "busy" });
		c.on("push", (d) => {
			const m = (d as { message: { id: string; body: string } }).message;
			void c.call("reply", {
				messageId: m.id,
				body: `reviewer got: ${m.body}`,
			});
		});
		c.on("interrupt", (d) => {
			const { requestId } = d as { requestId: string };
			void c.call("interrupt_result", {
				requestId,
				result: busy ? "interrupted" : "not-running",
			});
			busy = false;
			void c.call("set_status", { status: "idle" });
		});
	}
}
console.log(
	`${selected.length} fake agents on ${SOCKET}; transcript ${transcript}`,
);
const stop = () => {
	for (const c of clients) c.close();
	process.exit(0);
};
process.on("SIGINT", stop);
process.on("SIGTERM", stop);
