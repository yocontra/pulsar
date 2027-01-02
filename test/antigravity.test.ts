import { expect, test } from "bun:test";
import { mkdirSync, symlinkSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { join } from "node:path";
import {
	antigravityImagesByEnvelope,
	antigravitySource,
	antigravityToolMediaByCall,
	readAntigravitySession,
} from "../src/harnesses/antigravity.ts";
import { antigravityTerminalWait } from "../src/harnesses/antigravity-dialog.ts";
import {
	antigravityActiveConversation,
	antigravityFiles,
	antigravityIdent,
	antigravityServerProcess,
	antigravitySession,
	legacyMcpGeneration,
	legacyMcpMatchesBirth,
	nativeAntigravityPid,
	nativeAntigravityProcess,
	nativeAntigravityProcesses,
	verifyAntigravityRoot,
} from "../src/harnesses/antigravity-ident.ts";
import { processStart } from "../src/processes.ts";
import { TranscriptTailer } from "../src/transcripts/tailer.ts";
import { PNG_BASE64 } from "./fixtures/acp-image-samples.ts";
import { SAMPLE_PDF } from "./fixtures/sample-pdf.ts";
import {
	agentClient,
	operator,
	registration,
	withDaemon,
	withTempDir,
} from "./helpers.ts";

const first = "11111111-1111-4111-8111-111111111111";
const second = "22222222-2222-4222-8222-222222222222";
const root = "/home/test/.gemini/antigravity-cli";
const logLine = (id: string) =>
	`I1124 22:01:02.345678 122 server.go:1287] Starting conversation update stream for ${id}`;
const { DatabaseSync } = createRequire(import.meta.url)(
	"node:sqlite",
) as typeof import("node:sqlite");
const varint = (v: number): number[] => {
	const b: number[] = [];
	while (v >= 128) {
		b.push((v % 128) | 128);
		v = Math.floor(v / 128);
	}
	return [...b, v];
};
const emb = (field: number, bytes: number[]) => [
	...varint(field * 8 + 2),
	...varint(bytes.length),
	...bytes,
];
const pbPayload = (type: number, text: string, media: number[] = []) =>
	Uint8Array.from([
		...emb(5, emb(1, [8, ...varint(1_700_000_000)])),
		...emb(type === 14 ? 19 : 20, [
			...emb(type === 14 ? 2 : 1, [...Buffer.from(text)]),
			...emb(3, [...Buffer.from("private auxiliary text")]),
			...media,
		]),
	]);

test("closed native sessions can be looked up by exact conversation id", () =>
	withTempDir("pulsar-agy-history-", async (dir) => {
		const convs = join(dir, "conversations");
		mkdirSync(convs);
		const db = new DatabaseSync(join(convs, `${first}.db`));
		const summaries = new DatabaseSync(join(dir, "conversation_summaries.db"));
		try {
			db.exec(
				`CREATE TABLE trajectory_meta(cascade_id TEXT); INSERT INTO trajectory_meta VALUES ('${second}')`,
			);
			summaries.exec(
				"CREATE TABLE conversation_summaries(conversation_id TEXT, workspace_uris TEXT, title TEXT, last_modified_time TEXT)",
			);
			summaries
				.prepare("INSERT INTO conversation_summaries VALUES (?,?,?,?)")
				.run(
					first,
					JSON.stringify([
						"https://example.com",
						"file:///workspace/my%20project",
					]),
					"Saved work",
					"2026-11-25 05:52:41.955703+00:00",
				);
			expect([
				await readAntigravitySession(first, convs),
				await readAntigravitySession(`../${first}`, convs),
			]).toEqual([null, null]);
			db.prepare("UPDATE trajectory_meta SET cascade_id = ?").run(first);
			expect(await readAntigravitySession(first, convs)).toEqual({
				cwd: "/workspace/my project",
				name: "Saved work",
				lastSeen: 1795585961955,
			});
		} finally {
			summaries.close();
			db.close();
		}
	}));

test("Antigravity process matching, files, foreign store, PID & log priority", async () => {
	expect([
		antigravityIdent.matchProcess("/opt/bin/agy --continue"),
		antigravityIdent.matchProcess("node --label agy"),
		nativeAntigravityProcess("agy acp"),
		nativeAntigravityProcess("agy --remote-control"),
		nativeAntigravityProcess("agy --log-file=/tmp/cli-server.log server run"),
		nativeAntigravityProcess("agy server run"),
		nativeAntigravityProcess("agy --log-file /tmp/cli-server.log server run"),
		nativeAntigravityProcess("agy --dangerously-skip-permissions"),
		nativeAntigravityProcess('agy -i "server status"'),
		antigravityServerProcess("agy --log-file=/tmp/cli-server.log server run"),
		antigravityServerProcess("agy --dangerously-skip-permissions"),
	]).toEqual([
		true,
		false,
		false,
		true,
		false,
		false,
		false,
		true,
		true,
		true,
		false,
	]);
	const convs = `${root}/conversations`;
	const log = `${root}/log/cli-20261124_220102.log`;
	const newer = `${root}/log/cli-20261124_235500.log`;
	const sideLog = `${root}/log/cli-20261124_235900.log`;
	expect(
		antigravityFiles(
			`fcwd\nn/project\nf1\nn${log}\nf2\nn${newer}\nf29\nn${sideLog}\nf3\nn${convs}/${first}.db`,
			convs,
		),
	).toEqual({ cwd: "/project", sessions: [first], presence: [], log: newer });
	expect(
		antigravityActiveConversation(
			`${logLine(first)}\n${logLine(second)}\n${logLine(first)} trailing`,
		),
	).toBe(second);
	expect(
		antigravityActiveConversation(
			`I0102 03:29:41.500637 11700 server.go:2361] Sending user message to conversation ${second} (items=1)\n`,
		),
	).toBe(second);
	expect(
		antigravityActiveConversation(
			`${logLine(first)}\nI0102 03:29:41.500637 11700 server.go:2361] Sending user message to conversation ${second} (items=1)\n`,
		),
	).toBe(first);

	const run = async (_cmd: string, args: string[]) => ({
		stdout:
			args[0] === "-axo"
				? " 130 /opt/bin/agy\n 131 agy\n"
				: " 130 55 /opt/bin/agy --continue\n 131 56 agy acp\n",
		ok: true,
		code: 0,
		timedOut: false,
		error: null,
	});
	expect(
		(
			await nativeAntigravityProcesses(
				async () => null,
				run,
				async () => new Map(),
			)
		).processes,
	).toEqual([{ pid: 130, ppid: 55, args: "/opt/bin/agy --continue" }]);

	const argv = "agy acp --stdio";
	const runPid = async () => ({
		ok: true,
		stdout: argv,
		code: 0,
		timedOut: false,
		error: null,
	});
	expect([
		await nativeAntigravityPid(19, runPid),
		await nativeAntigravityPid(-1, runPid),
	]).toEqual([false, false]);

	const foreign = "/home/scratch/.gemini/antigravity-cli";
	expect(
		await antigravitySession(`f80\nn${foreign}/presence/${first}.lock`, convs),
	).toMatchObject({ sessionId: null, foreignStore: true });
	expect(
		(
			await antigravitySession(
				`f80\nn${foreign}/presence/${first}.lock\nf81\nn${root}/presence/${second}.lock`,
				convs,
			)
		).foreignStore,
	).toBeUndefined();

	const birth = 1_700_000_000_000;
	expect([
		legacyMcpGeneration(`123.${(birth + 500).toString(36)}`),
		legacyMcpGeneration("123.extra.trailing"),
		legacyMcpMatchesBirth(birth + 500, birth),
		legacyMcpMatchesBirth(birth - 60_000, birth),
	]).toEqual([{ pid: 123, time: birth + 500 }, null, true, false]);
});

test("idle Antigravity closes DB keeping log; subagent log hint resolves root DB", () =>
	withTempDir("pulsar-agy-idle-", async (dir) => {
		const convs = join(dir, "conversations");
		const logDir = join(dir, "log");
		mkdirSync(convs);
		mkdirSync(logDir);
		const log = join(logDir, "cli-20261124_220102.log");
		writeFileSync(log, logLine(first));
		const fds = `fcwd\nn/work\nf2\nn${log}`;
		expect((await antigravitySession(fds, convs)).sessionId).toBeNull();
		writeFileSync(join(convs, `${first}.db`), "");
		expect((await antigravitySession(fds, convs)).sessionId).toBe(first);
		expect(
			(await antigravitySession(`${fds}\nf3\nn${convs}/${second}.db`, convs))
				.sessionId,
		).toBeNull();

		const newLog = join(logDir, "cli-20261210_110000.log");
		writeFileSync(newLog, logLine(second));
		const sumDb = new DatabaseSync(join(dir, "conversation_summaries.db"));
		sumDb.exec(
			"CREATE TABLE conversation_summaries (conversation_id TEXT PRIMARY KEY, parent_conversation_id TEXT, title TEXT, last_modified_time INTEGER, status TEXT, killed INTEGER)",
		);
		sumDb
			.prepare(
				"INSERT INTO conversation_summaries VALUES (?, ?, 'Sub', 0, 'CASCADE_RUN_STATUS_IDLE', 0)",
			)
			.run(second, first);
		sumDb.close();
		writeFileSync(join(convs, `${second}.db`), "");
		expect(
			(
				await antigravitySession(
					`fcwd\nn/work\nf7\nn${newLog}\nf8\nn${convs}/${first}.db`,
					convs,
				)
			).sessionId,
		).toBe(first);

		// Antigravity 1.6.7 client holds no conversation DB and opens a newer
		// non-stdio log; a killed child hint on stdio must still resolve to root.
		const emptySideLog = join(logDir, "cli-20261210_120000.log");
		writeFileSync(emptySideLog, "server.go:100] Starting language server\n");
		const sumDb2 = new DatabaseSync(join(dir, "conversation_summaries.db"));
		sumDb2
			.prepare(
				"UPDATE conversation_summaries SET killed = 1 WHERE conversation_id = ?",
			)
			.run(second);
		sumDb2.close();
		expect(
			(
				await antigravitySession(
					`fcwd\nn/work\nf1\nn${newLog}\nf29\nn${emptySideLog}`,
					convs,
				)
			).sessionId,
		).toBe(first);

		if (process.platform !== "win32") {
			// verifyAntigravityRoot resolves root from killed child log hint with no open DB.
			const realHome = process.env.HOME;
			const agyRoot = join(dir, ".gemini", "antigravity-cli");
			mkdirSync(join(agyRoot, "conversations"), { recursive: true });
			mkdirSync(join(agyRoot, "log"), { recursive: true });
			writeFileSync(join(agyRoot, "conversations", `${first}.db`), "");
			writeFileSync(join(agyRoot, "conversations", `${second}.db`), "");
			const rootSum = new DatabaseSync(
				join(agyRoot, "conversation_summaries.db"),
			);
			rootSum.exec(
				"CREATE TABLE conversation_summaries (conversation_id TEXT PRIMARY KEY, parent_conversation_id TEXT, title TEXT, last_modified_time INTEGER, status TEXT, killed INTEGER)",
			);
			rootSum
				.prepare(
					"INSERT INTO conversation_summaries VALUES (?, ?, 'Sub', 0, 'CASCADE_RUN_STATUS_IDLE', 1)",
				)
				.run(second, first);
			rootSum.close();
			const stdio = join(agyRoot, "log", "cli-20261210_110000.log");
			writeFileSync(stdio, logLine(second));
			const side = join(agyRoot, "log", "cli-20261210_120000.log");
			writeFileSync(side, "server.go:100] Starting language server\n");
			const unrelated = "33333333-3333-4333-8333-333333333333";
			writeFileSync(join(agyRoot, "conversations", `${unrelated}.db`), "");
			process.env.HOME = dir;
			try {
				const holder = Bun.spawn(
					["sh", "-c", 'exec 1>>"$1" 9<"$2"; exec sleep 5', "_", stdio, side],
					{ stderr: "ignore" },
				);
				try {
					await Bun.sleep(100);
					expect(await verifyAntigravityRoot(holder.pid, first)).toBe(true);
					expect(await verifyAntigravityRoot(holder.pid, unrelated)).toBe(
						false,
					);
				} finally {
					holder.kill();
					await holder.exited;
				}
			} finally {
				if (realHome === undefined) delete process.env.HOME;
				else process.env.HOME = realHome;
			}
		}
	}));

test.skipIf(process.platform === "win32")(
	"Antigravity reads WAL history, inline user images, tool attachments & pending dialogs",
	() =>
		withTempDir("pulsar-agy-media-", async (dir) => {
			const path = join(dir, `${first}.db`);
			const db = new DatabaseSync(path);
			const png = Buffer.concat([
				Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
				Buffer.alloc(300_000, 7),
			]);
			const attachment = (bytes: Buffer, claimed = "image/png") =>
				emb(9, [
					...emb(1, [...Buffer.from(claimed)]),
					...emb(5, [...Buffer.from("/should/never/read.png")]),
					...emb(2, [...bytes]),
				]);
			const tailer = new TranscriptTailer({
				resolve: async (id) => ({
					source: antigravitySource(path, id === first ? first : second),
					parse: () => [],
				}),
			});
			try {
				db.exec(
					"PRAGMA journal_mode=WAL; CREATE TABLE trajectory_meta(cascade_id TEXT); CREATE TABLE steps(idx INTEGER PRIMARY KEY, step_type INTEGER, status INTEGER, step_format INTEGER, metadata BLOB, step_payload BLOB)",
				);
				db.prepare("INSERT INTO trajectory_meta VALUES (?)").run(first);
				const ins = db.prepare("INSERT INTO steps VALUES (?, ?, ?, 0, ?, ?)");
				ins.run(
					0,
					14,
					3,
					null,
					pbPayload(14, "", [
						...attachment(png, "image/gif"),
						...attachment(png),
					]),
				);
				ins.run(1, 14, 3, null, pbPayload(14, "prompt 1"));
				const source = antigravitySource(path, first);
				expect((await source.poll())!.events.at(-1)?.text).toBe("prompt 1");
				ins.run(2, 14, 3, null, pbPayload(14, "new prompt in WAL"));
				expect((await source.poll())?.events.at(-1)).toMatchObject({
					id: `${first}#2`,
					text: "new prompt in WAL",
				});

				const imgEvent = (await tailer.read(first, null))!.events[0]!;
				const img = imgEvent.images![0]!;
				expect(imgEvent.images).toMatchObject([
					{ mediaType: "image/png", bytes: png.length },
				]);
				expect(await tailer.image(first, img.id)).toEqual({
					ok: true,
					mediaType: "image/png",
					data: png,
				});
				expect(await tailer.image(second, img.id)).toMatchObject({
					ok: false,
					reason: "not_found",
				});

				const envId = "m_test000001";
				ins.run(
					3,
					14,
					3,
					null,
					pbPayload(
						14,
						`[human operator - Test] test\n— via Pulsar from phone · reply: respond ${envId}`,
						attachment(png),
					),
				);
				expect(
					(await antigravityImagesByEnvelope(first, new Set([envId]), dir))
						.get(envId)
						?.images[0]?.data.equals(png),
				).toBe(true);
				const alias = join(dir, "alias.db");
				symlinkSync(path, alias);
				expect(
					await antigravitySource(alias, first).image(img.id),
				).toMatchObject({
					ok: false,
					reason: "not_found",
				});

				const pdf = Buffer.from(SAMPLE_PDF);
				const smallPng = Buffer.from(PNG_BASE64, "base64");
				const meta = (id: string) => [
					...emb(1, [8, ...varint(1_700_000_000)]),
					...emb(4, [
						...emb(1, [...Buffer.from(id)]),
						...emb(2, [...Buffer.from("read_file")]),
						...emb(3, [
							...Buffer.from(
								JSON.stringify({ Path: "/work/docs/Project guide.pdf" }),
							),
						]),
					]),
				];
				const part = (mime: string, bytes: Buffer) =>
					emb(4, [...emb(1, [...Buffer.from(mime)]), ...emb(2, [...bytes])]);
				const res = (id: string, status: number, data: number[]) =>
					Buffer.from([
						32,
						status,
						...emb(5, meta(id)),
						...emb(140, emb(2, [...emb(1, [...Buffer.from("Read")]), ...data])),
					]);
				const step = (
					idx: number,
					type: number,
					status: number,
					metaBytes: Buffer | null,
					payload: Uint8Array | Buffer,
				) => ins.run(idx, type, status, metaBytes, payload);
				step(
					200,
					132,
					3,
					Buffer.from(meta("single")),
					res("single", 3, [
						...part("application/pdf", pdf),
						...part("image/png", smallPng),
					]),
				);
				step(
					201,
					132,
					3,
					Buffer.from(meta("failed")),
					res("failed", 7, part("application/pdf", pdf)),
				);
				expect([
					...(
						await antigravityToolMediaByCall(
							first,
							new Set(["single", "failed"]),
							dir,
						)
					).keys(),
				]).toEqual(["single"]);

				const str = (f: number, v: string) => emb(f, [...Buffer.from(v)]);
				step(
					202,
					132,
					9,
					null,
					Uint8Array.from([
						8,
						...varint(132),
						32,
						9,
						...emb(
							56,
							emb(
								21,
								emb(1, [...str(1, "command"), ...str(2, "printf fixture")]),
							),
						),
					]),
				);
				expect(antigravityTerminalWait(first, dir)).toEqual({
					step: 202,
					commands: ["printf fixture"],
				});
			} finally {
				tailer.close();
				db.close();
			}
		}),
);

test.skipIf(process.platform === "win32")(
	"legacy PID promotion, managed ACP & unknown MCP adoption respect birth",
	() =>
		withDaemon(async ({ daemon, home }) => {
			const old = await agentClient(
				registration({
					harness: "antigravity",
					role: "mcp",
					pid: process.pid,
					sessionId: null,
					cwd: home,
					meta: { processStart: "untrusted" },
				}),
			);
			const managed = await agentClient(
				registration({
					harness: "antigravity",
					cwd: home,
					sessionId: second,
					pid: 42_002,
					meta: { acp: "1" },
				}),
			);
			const unknown = await agentClient(
				registration({
					harness: "unknown",
					role: "mcp",
					cwd: home,
					pid: 42_001,
				}),
			);
			const op = await operator();
			try {
				const rec = daemon.service.registry.get(old.agent.id)!;
				const birth = (await processStart(process.pid))!;
				expect(rec.meta.processStart).toBe(birth);
				rec.createdAt = Date.now() - 100;
				const seen: unknown[] = [];
				daemon.service.events.on("sessionRekey", (e) => seen.push(e));
				const scan = (
					rows: Array<{ id: string; pid: number; ps: string }>,
					intervalMs = 1,
				) =>
					daemon.service.registry.runScan("antigravity", {
						intervalMs,
						tracksPid: true,
						sessions: () =>
							rows.map((r) => ({
								harness: "antigravity",
								sessionId: r.id,
								pid: r.pid,
								cwd: home,
								status: "unknown",
								meta: { processStart: r.ps },
							})),
					});
				await scan([{ id: first, pid: process.pid, ps: "other" }]);
				expect(seen).toEqual([]);
				await scan([{ id: first, pid: process.pid, ps: birth }]);
				expect([
					seen,
					daemon.service.registry.get(managed.agent.id)?.pid,
				]).toEqual([
					[{ from: old.agent.id, to: `antigravity:${first}` }],
					42_002,
				]);

				const sent = await op.call<{ message: { id: string } }>("send", {
					to: `agent:${unknown.agent.id}`,
					body: "Keep unread",
				});
				const third = "33333333-3333-4333-8333-333333333333";
				await scan([{ id: third, pid: 42_001, ps: "same birth" }], 20_000);
				const id = `antigravity:${third}`;
				expect(await unknown.client.call("whoami")).toMatchObject({
					agent: { id, registered: true },
					unread: 1,
				});
				expect(daemon.store.receipt(sent.message.id, id)).toMatchObject({
					messageId: sent.message.id,
					agentId: id,
				});
			} finally {
				op.close();
				old.client.close();
				managed.client.close();
				unknown.client.close();
			}
		}),
);
