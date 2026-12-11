import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import {
	appendFileSync,
	chmodSync,
	mkdirSync,
	mkdtempSync,
	rmSync,
	writeFileSync,
} from "node:fs";
import { createServer, type Server } from "node:net";
import { tmpdir } from "node:os";
import { delimiter, join } from "node:path";
import {
	claudeSessionDir,
	claudeSubagentTranscript,
	listClaudeSubagents,
	TASK_QUIET_MS,
} from "../src/harnesses/claude-subagents.ts";
import {
	listCodexSubagents,
	listOmpSubagents,
	listOpencodeSubagents,
} from "../src/harnesses/more-subagents.ts";
import { openFilesSource } from "../src/harnesses/pi-sessions.ts";
import { processSnapshot } from "../src/processes.ts";
import {
	isAddress,
	isLocalSubagentId,
	splitAddress,
	splitSubagentId,
} from "../src/service/pool.ts";
import { newParseState } from "../src/transcripts/types.ts";
import {
	agentClient,
	operator,
	registration,
	restoreEnv,
	withDaemon,
} from "./helpers.ts";
import {
	agentRecord,
	rec,
	writeClaudeSub,
	writeClaudeTeam,
} from "./subagent-fixtures.ts";

const dir = mkdtempSync(join(tmpdir(), "p-sub-")),
	saved = {
		CLAUDE_CONFIG_DIR: process.env.CLAUDE_CONFIG_DIR,
		HOME: process.env.HOME,
		CODEX_HOME: process.env.CODEX_HOME,
		PATH: process.env.PATH,
		XDG_STATE_HOME: process.env.XDG_STATE_HOME,
	};
afterAll(() => {
	for (const [k, v] of Object.entries(saved)) restoreEnv(k, v);
	rmSync(dir, { recursive: true, force: true });
});

const wsFrame = (text: string): Buffer => {
	const body = Buffer.from(text),
		hdr =
			body.length < 126
				? Buffer.from([0x81, body.length])
				: Buffer.from([0x81, 126, body.length >> 8, body.length & 255]);
	return Buffer.concat([hdr, body]);
};

test("subagent id parsing splits local and remote addresses", () => {
	const local = "claude:abc/sub:a1",
		remote = "0b5e1c2d-0000-4000-8000-000000000001/claude:abc/sub:a1";
	expect([
		isLocalSubagentId(local),
		isAddress(local),
		splitAddress(local),
		splitSubagentId(local),
		isLocalSubagentId(remote),
		isAddress(remote),
		splitAddress(remote)?.machineId,
		splitSubagentId(remote)?.parentId,
	]).toEqual([
		true,
		false,
		null,
		{ parentId: "claude:abc", key: "a1" },
		false,
		true,
		"0b5e1c2d-0000-4000-8000-000000000001",
		"0b5e1c2d-0000-4000-8000-000000000001/claude:abc",
	]);
});

describe("Claude & OMP subagents", () => {
	const config = join(dir, "claude"),
		lead = agentRecord(),
		now = Date.parse("2026-11-10T12:00:00.000Z");

	beforeAll(() => {
		process.env.CLAUDE_CONFIG_DIR = config;
		const sessionDir = claudeSessionDir(lead.cwd, lead.sessionId)!;
		writeClaudeTeam(config, "t", lead.sessionId!, [
			{ name: "reviewer", joinedAt: Date.parse("2026-11-10T10:30:00.000Z") },
		]);
		writeClaudeSub(
			sessionDir,
			"a0done",
			{
				agentType: "Explore",
				description: "Find",
				toolUseId: "toolu_1",
				finished: true,
			},
			{ mtime: now - 60_000 },
		);
		writeClaudeSub(
			sessionDir,
			"a1run",
			{
				agentType: "general-purpose",
				description: "Fix",
				toolUseId: "toolu_2",
			},
			{ mtime: now - 5_000 },
		);
		writeClaudeSub(
			sessionDir,
			"a3mate",
			{
				agentType: "general-purpose",
				name: "reviewer",
				taskKind: "in_process_teammate",
				teamName: "t",
				color: "cyan",
			},
			{ mtime: now - 5 * 60_000, started: "2026-11-10T10:30:00.000Z" },
		);
		writeClaudeSub(
			sessionDir,
			"a4nested",
			{
				agentType: "Explore",
				description: "Nested",
				toolUseId: "toolu_9",
				parentAgentId: "a1run",
				finished: true,
			},
			{ mtime: now - 1000 },
		);
	});

	test("lists tasks, teammates, nested runs & turn-end idle", async () => {
		const by = new Map(
			(await listClaudeSubagents(lead, now)).map((f) => [f.key, f]),
		);
		expect([
			[...by.keys()].sort(),
			by.get("a0done")?.state,
			by.get("a1run")?.state,
			by.get("a4nested")?.parentKey,
			by.get("a3mate")?.state,
			by.get("a3mate")?.color,
		]).toEqual([
			["a0done", "a1run", "a3mate", "a4nested"],
			"done",
			"running",
			"a1run",
			"idle",
			"cyan",
		]);
		const t = await claudeSubagentTranscript(lead, by.get("a0done")!);
		expect(
			t!
				.parse(
					await Bun.file(by.get("a0done")!.file!).text(),
					newParseState({ atStart: true }),
				)
				.map((e) => e.text),
		).toContain("done by a0done");
		expect(
			await listClaudeSubagents(agentRecord({ sessionId: "../../etc" })),
		).toEqual([]);

		const p2 = agentRecord({ sessionId: "a1111111" }),
			f2 = claudeSessionDir(p2.cwd, p2.sessionId)!;
		writeClaudeSub(
			f2,
			"aa01",
			{ agentType: "worker" },
			{ mtime: now - TASK_QUIET_MS - 10_000 },
		);
		appendFileSync(
			join(f2, "subagents", "agent-aa01.jsonl"),
			rec({
				type: "assistant",
				agentId: "aa01",
				message: { role: "assistant", stop_reason: "end_turn" },
			}),
		);
		expect((await listClaudeSubagents(p2, now))[0]?.waitStatus).toBe("idle");
	});

	test("omp subagents list sessions & resolve openFiles", async () => {
		const home = join(dir, "omp-home"),
			cwd = "/work/omp-demo",
			session = "0000bbbb-1111-4222-8333-444455556666";
		process.env.HOME = home;
		const file = join(
				home,
				".omp",
				"agent",
				"sessions",
				"--work-omp-demo--",
				`2026-11-10T10-00-00-000Z_${session}.jsonl`,
			),
			folder = file.slice(0, -6),
			head = (name: string) =>
				rec({ type: "title", title: name }) +
				rec({
					type: "session",
					id: name,
					parentSession: session,
					cwd,
					timestamp: "2026-11-10T10:05:00.000Z",
				});
		mkdirSync(folder, { recursive: true });
		writeFileSync(file, rec({ type: "title", title: "" }));
		writeFileSync(
			join(folder, "Scout.jsonl"),
			`${head("Scout")}${rec({ type: "custom", customType: "session_exit", data: {} })}`,
		);
		writeFileSync(
			join(folder, "Builder.jsonl"),
			`${head("Builder")}${rec({ type: "model_change", modelId: "fixture-alpha" })}`,
		);

		const parent = agentRecord({
				id: "omp:pid:1",
				harness: "omp",
				sessionId: session,
				cwd,
			}),
			by = new Map((await listOmpSubagents(parent)).map((f) => [f.name, f]));
		expect(by.get("Scout")).toMatchObject({
			state: "done",
			waitStatus: "gone",
			model: null,
		});
		expect(by.get("Builder")).toMatchObject({
			state: "running",
			model: "fixture-alpha",
		});

		const savedOpen = openFilesSource.fn;
		openFilesSource.fn = async () => [join(folder, "Builder.jsonl"), file];
		try {
			expect(
				(
					await listOmpSubagents(
						agentRecord({
							harness: "omp",
							sessionId: null,
							cwd,
							id: "omp:pid:84724",
							pid: 84724,
						}),
					)
				)
					.map((f) => f.name)
					.sort(),
			).toEqual(["Builder", "Scout"]);
		} finally {
			openFilesSource.fn = savedOpen;
		}
	});
});

test("Codex app-server threads & OpenCode subagents + MCP child identity", async () => {
	const cHome = join(dir, "codex");
	mkdirSync(join(cHome, "app-server-control"), { recursive: true });
	process.env.CODEX_HOME = cHome;
	const threads = [
			{
				id: "t-child",
				parentThreadId: "t-lead",
				agentNickname: "Ada",
				agentRole: "worker",
				createdAt: 1_790_000_000,
				updatedAt: 1_790_000_100,
				status: { type: "active" },
			},
		],
		server: Server = createServer((sock) => {
			let buf = Buffer.alloc(0),
				open = false;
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
					let n = buf[1]! & 0x7f,
						off = 2;
					if (n === 126) {
						n = buf.readUInt16BE(2);
						off = 4;
					}
					if (buf.length < off + 4 + n) return;
					const mask = buf.subarray(off, off + 4),
						body = Buffer.from(buf.subarray(off + 4, off + 4 + n));
					for (let i = 0; i < n; i++) body[i] = body[i]! ^ mask[i % 4]!;
					buf = buf.subarray(off + 4 + n);
					const msg = JSON.parse(body.toString()) as {
						id?: number;
						method: string;
					};
					if (msg.id !== undefined)
						sock.write(
							wsFrame(
								JSON.stringify({
									id: msg.id,
									result: msg.method === "thread/list" ? { data: threads } : {},
								}),
							),
						);
				}
			});
		});
	await new Promise<void>((r) =>
		server.listen(
			join(cHome, "app-server-control", "app-server-control.sock"),
			r,
		),
	);
	try {
		const [sub] = await listCodexSubagents(
			agentRecord({
				id: "codex:t-lead",
				harness: "codex",
				sessionId: "t-lead",
			}),
		);
		expect(sub).toMatchObject({
			key: "t-child",
			name: "Ada",
			kind: "thread",
			agentType: "worker",
			state: "running",
		});
	} finally {
		server.close();
	}

	const bin = join(dir, "oc-bin"),
		routes = join(dir, "oc-routes.json"),
		stub = (name: string, body: string) => {
			writeFileSync(join(bin, name), body);
			chmodSync(join(bin, name), 0o755);
		};
	mkdirSync(bin, { recursive: true });
	stub(
		"opencode",
		`#!${process.execPath}\nconst fs=require("node:fs"),args=process.argv.slice(2),r=JSON.parse(fs.readFileSync(${JSON.stringify(routes)},"utf8"));const key=args[1]==="session.active"||args[2]==="/api/session/active"?"session.active":args[1]+" "+args[2]+(args[3]==="--param"?"?"+args[4]:"");process.stdout.write(JSON.stringify(r[key]??{}));`,
	);
	stub("ps", `#!/bin/sh\necho "99999 1 opencode-fake serve --service"\n`);
	process.env.PATH = `${bin}${delimiter}${saved.PATH}`;
	process.env.PULSAR_PS = join(bin, "ps");
	process.env.XDG_STATE_HOME = join(dir, "oc-state");
	writeFileSync(
		routes,
		JSON.stringify({
			"GET /api/session/ses_lead": {
				data: { id: "ses_lead", directory: "/tmp", parentID: null },
			},
			"GET /api/session/ses_kid1": {
				data: { id: "ses_kid1", directory: "/tmp", parentID: "ses_lead" },
			},
			"GET /api/session?limit=500&order=desc": { data: [] },
			"GET /api/session?parentID=ses_lead": {
				data: [
					{
						id: "ses_kid1",
						parentID: "ses_lead",
						title: "explore",
						agent: "explore",
						time: { created: 1_790_000_000_000, updated: 1_790_000_005_000 },
					},
				],
			},
			"session.active": { data: { ses_kid1: { type: "running" } } },
		}),
	);
	await processSnapshot(0);
	try {
		expect(
			(
				await listOpencodeSubagents(
					agentRecord({
						id: "opencode:ses_lead",
						harness: "opencode",
						sessionId: "ses_lead",
					}),
				)
			).map((f) => f.key),
		).toEqual(["ses_kid1"]);
		await withDaemon(async () => {
			const a = await agentClient(
					registration({
						harness: "opencode",
						role: "mcp",
						sessionId: "ses_kid1",
					}),
				),
				issuer = await operator();
			try {
				expect(a.agent.id).toBe("opencode:ses_lead/sub:ses_kid1");
				const sent = await issuer.call<{ message: { id: string } }>("send", {
					to: `agent:${a.agent.id}`,
					body: "one",
				});
				expect(
					(
						await a.client.call<{ message: { fromId: string } }>("reply", {
							messageId: sent.message.id,
							body: "right",
						})
					).message.fromId,
				).toBe(a.agent.id);
			} finally {
				issuer.close();
				a.client.close();
			}
		});
	} finally {
		process.env.PATH = saved.PATH;
		delete process.env.PULSAR_PS;
		await processSnapshot(0);
	}
});
