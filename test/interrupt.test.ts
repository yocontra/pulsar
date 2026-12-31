import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { createServer, type Server } from "node:net";
import { tmpdir } from "node:os";
import { delimiter, join } from "node:path";
import { isClaudeSessionId } from "../src/harnesses/claude.ts";
import { driverFor } from "../src/harnesses/index.ts";
import type { HarnessDriver } from "../src/harnesses/types.ts";
import type { Agent } from "../src/types.ts";
import { restoreEnv, until } from "./helpers.ts";
import { createServiceRig } from "./http-harness.ts";

const dir = mkdtempSync(join(tmpdir(), "p-int-"));
const saved = {
	CODEX_HOME: process.env.CODEX_HOME,
	CLAUDE_CONFIG_DIR: process.env.CLAUDE_CONFIG_DIR,
};
const agent = (over: Partial<Agent>): Agent => ({
	id: "x",
	name: "x",
	harness: "codex",
	sessionId: "thread-1",
	pid: null,
	cwd: "/work",
	project: null,
	branch: null,
	tags: [],
	status: "busy",
	model: null,
	activity: null,
	inbound: "accept",
	registered: true,
	reach: "pull",
	lastSeen: 0,
	createdAt: 0,
	meta: {},
	...over,
});

const calls: Array<{ method: string; params: unknown }> = [];
let [turnStatus, interruptError, server]: [string, string | null, Server] = [
	"inProgress",
	null,
	undefined!,
];
const frame = (text: string) => {
	const d = Buffer.from(text);
	return Buffer.concat([
		d.length < 126
			? Buffer.from([0x81, d.length])
			: Buffer.from([0x81, 126, d.length >> 8, d.length & 0xff]),
		d,
	]);
};

beforeAll(async () => {
	const home = join(dir, "codex");
	mkdirSync(join(home, "app-server-control"), { recursive: true });
	process.env.CODEX_HOME = home;
	server = createServer((sock) => {
		let [buf, open] = [Buffer.alloc(0), false];
		sock.on("data", (chunk) => {
			buf = Buffer.concat([buf, chunk]);
			if (!open) {
				const end = buf.indexOf("\r\n\r\n");
				if (end < 0) return;
				buf = buf.subarray(end + 4);
				open = true;
				sock.write(
					"HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\n\r\n",
				);
			}
			while (buf.length >= 6) {
				let [n, off] = [buf[1]! & 0x7f, 2];
				if (n === 126) [n, off] = [buf.readUInt16BE(2), 4];
				if (buf.length < off + 4 + n) return;
				const [mask, body] = [
					buf.subarray(off, off + 4),
					Buffer.from(buf.subarray(off + 4, off + 4 + n)),
				];
				for (let i = 0; i < n; i++) body[i] = body[i]! ^ mask[i % 4]!;
				buf = buf.subarray(off + 4 + n);
				const msg = JSON.parse(body.toString()) as {
					id?: number;
					method: string;
					params?: unknown;
				};
				calls.push({ method: msg.method, params: msg.params });
				if (msg.id === undefined) continue;
				const reply = (o: object) =>
					sock.write(frame(JSON.stringify({ id: msg.id, ...o })));
				if (msg.method === "thread/turns/list")
					reply({ result: { data: [{ id: "turn-9", status: turnStatus }] } });
				else if (msg.method === "turn/interrupt" && interruptError)
					reply({ error: { code: -32600, message: interruptError } });
				else {
					if (msg.method === "turn/interrupt") turnStatus = "interrupted";
					reply({ result: {} });
				}
			}
		});
	});
	await new Promise<void>((r) =>
		server.listen(
			join(home, "app-server-control", "app-server-control.sock"),
			r,
		),
	);
});

afterAll(() => {
	server.close();
	restoreEnv("CODEX_HOME", saved.CODEX_HOME);
	restoreEnv("CLAUDE_CONFIG_DIR", saved.CLAUDE_CONFIG_DIR);
	rmSync(dir, { recursive: true, force: true });
});

describe("codex & claude interrupts", () => {
	const codex = driverFor("codex") as HarnessDriver;
	const claude = driverFor("claude") as HarnessDriver;
	const [config, fakeBin] = [join(dir, "claude"), join(dir, "fake-bin")];
	const claudeSaved = {
		PATH: process.env.PATH,
		TMUX: process.env.TMUX,
		TMUX_TMPDIR: process.env.TMUX_TMPDIR,
	};
	const record = (pid: number, rec: object) =>
		writeFileSync(
			join(config, "sessions", `${pid}.json`),
			JSON.stringify({ pid, sessionId: "thread-1", ...rec }),
		);

	beforeAll(() => {
		mkdirSync(join(config, "sessions"), { recursive: true });
		process.env.CLAUDE_CONFIG_DIR = config;
		mkdirSync(fakeBin, { recursive: true });
		writeFileSync(
			join(fakeBin, "tmux"),
			'#!/bin/sh\ncase "$1" in\n  display-message) case "$*" in *%17*) echo 910002 ;; esac ;;\n  if-shell) if [ -f "$CLAUDE_CONFIG_DIR/next.json" ]; then mv "$CLAUDE_CONFIG_DIR/next.json" "$CLAUDE_CONFIG_DIR/sessions/910002.json"; fi ;;\nesac\n',
			{ mode: 0o755 },
		);
		process.env.PATH = `${fakeBin}${delimiter}${claudeSaved.PATH ?? "/usr/bin:/bin"}`;
		process.env.TMUX_TMPDIR = join(dir, "tmux");
		delete process.env.TMUX;
	});
	afterAll(() => {
		for (const [k, v] of Object.entries(claudeSaved)) restoreEnv(k, v);
	});

	test("codex app-server & claude tmux-escape interrupts + path traversal", async () => {
		calls.length = 0;
		turnStatus = "inProgress";
		await until(() => codex.canInterrupt!(agent({})));
		expect(await codex.interrupt!(agent({}))).toEqual({
			result: "interrupted",
			via: "codex-app-server",
		});
		expect(calls.find((c) => c.method === "turn/interrupt")!.params).toEqual({
			threadId: "thread-1",
			turnId: "turn-9",
		});
		turnStatus = "completed";
		expect((await codex.interrupt!(agent({}))).result).toBe("not-running");
		turnStatus = "inProgress";
		interruptError = "thread not found: thread-1";
		expect(await codex.interrupt!(agent({}))).toMatchObject({
			result: "unsupported",
			detail: "thread not found: thread-1",
		});
		interruptError = null;

		record(910001, { status: "busy" });
		expect(
			claude.canInterrupt!(agent({ harness: "claude", pid: 910001 })),
		).toBe(false);
		const a = agent({ harness: "claude", pid: 910002 });
		record(910002, { status: "idle", tmux: "work:@3.%17" });
		await until(() => claude.canInterrupt!(a));
		expect((await claude.interrupt!(a)).result).toBe("not-running");
		for (const next of ["thread-1", "different"]) {
			record(910002, { status: "busy", tmux: "work:@3.%17" });
			writeFileSync(
				join(config, "next.json"),
				JSON.stringify({
					pid: 910002,
					sessionId: next,
					status: "idle",
					tmux: "work:@3.%17",
				}),
			);
			expect((await claude.interrupt!(a)).result).toBe(
				next === "thread-1" ? "interrupted" : "pending",
			);
		}
		record(910002, {
			status: "waiting",
			waitingFor: "permission prompt",
			tmux: "work:@3.%17",
		});
		writeFileSync(
			join(config, "next.json"),
			JSON.stringify({
				pid: 910002,
				sessionId: "thread-1",
				status: "idle",
				tmux: "work:@3.%17",
			}),
		);
		expect((await claude.interrupt!(a)).result).toBe("interrupted");
		record(910002, {
			status: "waiting",
			waitingFor: "dialog open",
			tmux: "work:@3.%17",
		});
		expect((await claude.interrupt!(a)).result).toBe("not-running");
		// The turn stopped, but its background shell still runs.
		record(910002, { status: "busy", tmux: "work:@3.%17" });
		writeFileSync(
			join(config, "next.json"),
			JSON.stringify({
				pid: 910002,
				sessionId: "thread-1",
				status: "shell",
				tmux: "work:@3.%17",
			}),
		);
		expect((await claude.interrupt!(a)).result).toBe("interrupted");
		expect((await claude.interrupt!(a)).result).toBe("not-running");
		expect(
			(
				await claude.interrupt!(
					agent({
						harness: "claude",
						pid: 910002,
						sessionId: "second",
						meta: { subagentOf: "claude:parent" },
					}),
				)
			).result,
		).toBe("unsupported");

		const proj = join(config, "projects", "-work-demo");
		mkdirSync(proj, { recursive: true });
		writeFileSync(join(proj, "0000aaaa-1111-4222-8333-444455556666.jsonl"), "");
		const locate = (sessionId: string) =>
			claude.transcript!.locate(
				agent({ harness: "claude", cwd: "/work/demo", sessionId }),
			);
		expect(await locate("0000aaaa-1111-4222-8333-444455556666")).toMatchObject({
			kind: "file",
		});
		expect([await locate("../secret"), isClaudeSessionId("../x")]).toEqual([
			null,
			false,
		]);
	});

	test.each(["opencode", "codex"])(
		"%s stopAgent targets only confirmed child & checks ACLs",
		async (harness) => {
			const rig = createServiceRig({ machine: "t" });
			const driver = driverFor(harness)!;
			const savedDriver = {
				canInterrupt: driver.canInterrupt,
				interrupt: driver.interrupt,
			};
			const sent: string[] = [];
			try {
				const parent = rig.seedAgent({
					harness,
					sessionId: "session-parent",
					pid: 4242,
					cwd: null,
					project: null,
					branch: null,
				});
				const child = agent({
					harness,
					id: `${parent.id}/sub:child`,
					pid: parent.pid,
					sessionId: "session-child",
					meta: { subagentOf: parent.id, subagentNative: "1" },
				});
				rig.service.registry.discoveredSubagent = (id) =>
					id === child.id ? child : undefined;
				driver.canInterrupt = () => true;
				driver.interrupt = async (target) => {
					sent.push(target.sessionId!);
					return { result: "interrupted", via: harness };
				};
				const op = { kind: "terminal" } as const;
				expect([
					rig.service.registry.view(child).capabilities?.stop,
					(await rig.service.stopAgent(op, child.id)).result,
				]).toEqual([true, "interrupted"]);
				await expect(
					rig.service.stopOptions(op, child.id),
				).rejects.toMatchObject({ code: "bad_request" });
				child.sessionId = parent.sessionId;
				expect((await rig.service.stopAgent(op, child.id)).result).toBe(
					"unsupported",
				);
				child.sessionId = "session-child";
				child.meta.subagentPull = "inbox";
				expect([
					(await rig.service.stopAgent(op, child.id)).result,
					sent,
				]).toEqual(["unsupported", ["session-child"]]);

				const other = rig.seedAgent({
					sessionId: "s-other",
					cwd: null,
					project: null,
					branch: null,
				});
				await expect(
					rig.service.stopAgent(
						{ kind: "agent", agentId: "pi:s-me" },
						other.id,
					),
				).rejects.toMatchObject({ code: "forbidden" });
			} finally {
				Object.assign(driver, savedDriver);
				rig.close();
			}
		},
	);
});
