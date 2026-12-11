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
	antigravityLogCandidates,
	antigravitySession,
	legacyMcpGeneration,
	legacyMcpMatchesBirth,
	nativeAntigravityPid,
	nativeAntigravityProcess,
	nativeAntigravityProcesses,
	parseAntigravityPresenceOwners,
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

function varint(v: number): number[] {
	const b: number[] = [];
	while (v >= 128) {
		b.push((v % 128) | 128);
		v = Math.floor(v / 128);
	}
	return [...b, v];
}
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
			db.exec("CREATE TABLE trajectory_meta(cascade_id TEXT)");
			db.prepare("INSERT INTO trajectory_meta VALUES (?)").run(second);
			expect(await readAntigravitySession(first, convs)).toBeNull();
			expect(await readAntigravitySession(`../${first}`, convs)).toBeNull();
			db.prepare("UPDATE trajectory_meta SET cascade_id = ?").run(first);
			expect(await readAntigravitySession(first, convs)).toEqual({
				cwd: null,
				lastSeen: expect.any(Number),
			});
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

test("Antigravity process matching, files, foreign store, PID verification & log priority", async () => {
	expect(antigravityIdent.matchProcess("/opt/bin/agy --continue")).toBe(true);
	expect(antigravityIdent.matchProcess("node --label agy")).toBe(false);
	for (const a of ["agy models", "agy acp", "agy agentapi send-message"])
		expect(nativeAntigravityProcess(a)).toBe(false);
	expect(nativeAntigravityProcess("agy --remote-control")).toBe(true);

	const convs = `${root}/conversations`;
	const log = `${root}/log/cli-20261124_220102.log`;
	const newer = `${root}/log/cli-20261124_235500.log`;
	expect(
		antigravityFiles(
			`fcwd\nn/project\nf1\nn${log}\nf2\nn${newer}\nf3\nn${convs}/${first}.db\nf5\nn/unrelated/${first}.db`,
			convs,
		),
	).toEqual({ cwd: "/project", sessions: [first], presence: [], log: newer });
	expect(
		antigravityActiveConversation(
			`${logLine(first)}\n${logLine(second)}\n${logLine(first)} untrusted trailing text`,
		),
	).toBe(second);
	expect(
		antigravityLogCandidates(
			`f1\nn${log}\nf2\nn${newer}\nf105\nn${root}/log/cli-20261210_131555.log`,
			convs,
		),
	).toEqual([newer, log, `${root}/log/cli-20261210_131555.log`]);

	const cmds: string[][] = [];
	const run = async (_cmd: string, args: string[]) => {
		cmds.push(args);
		const stdout =
			args[0] === "-axo"
				? " 130 /opt/bin/agy\n 131 agy\n 132 /opt/bin/not-agy\n"
				: args[3]?.includes("lstart")
					? " 130 55 Tue Nov 24 01:02:03 2026 /opt/bin/agy --continue\n 131 56 Tue Nov 24 01:02:03 2026 agy acp\n"
					: " 130 55 /opt/bin/agy --continue\n 131 56 agy acp\n";
		return { stdout, ok: true, code: 0, timedOut: false, error: null };
	};
	const found = await nativeAntigravityProcesses(
		async () => null,
		run,
		async () => new Map(),
	);
	expect(found.processes).toEqual([
		{ pid: 130, ppid: 55, args: "/opt/bin/agy --continue" },
	]);
	expect(
		await nativeAntigravityProcesses(
			async () => null,
			run,
			async () =>
				new Map([[130, { sessionId: first, observedAt: Date.now() }]]),
			[131],
		),
	).toMatchObject({
		partial: true,
		processes: [{ pid: 130, presence: { sessionId: first } }],
	});
	expect(
		parseAntigravityPresenceOwners(
			`p130\nn${root}/presence/${first}.lock\np131\nn${root}/presence/${first}.lock\nn${root}/presence/${second}.lock`,
			[`${root}/presence/${first}.lock`, `${root}/presence/${second}.lock`],
		),
	).toEqual(new Map([[130, first]]));

	let argv = "/opt/bin/agy --continue";
	const reqs: string[][] = [];
	const runPid = async (_c: string, args: string[]) => {
		reqs.push(args);
		return { ok: true, stdout: argv, code: 0, timedOut: false, error: null };
	};
	expect(await nativeAntigravityPid(19, runPid)).toBe(true);
	argv = "agy acp --stdio";
	expect(await nativeAntigravityPid(19, runPid)).toBe(false);
	expect(await nativeAntigravityPid(-1, runPid)).toBe(false);
	expect(reqs).toEqual([
		["-p", "19", "-o", "args="],
		["-p", "19", "-o", "args="],
	]);

	const foreign = "/home/scratch/.gemini/antigravity-cli";
	expect(
		await antigravitySession(
			`f80\nn${foreign}/presence/${first}.lock`,
			`${root}/conversations`,
		),
	).toMatchObject({ sessionId: null, foreignStore: true });
	expect(
		(
			await antigravitySession(
				`f80\nn${foreign}/presence/${first}.lock\nf81\nn${root}/presence/${second}.lock`,
				`${root}/conversations`,
			)
		).foreignStore,
	).toBeUndefined();

	const birth = 1_700_000_000_000;
	expect(legacyMcpGeneration(`123.${(birth + 500).toString(36)}`)).toEqual({
		pid: 123,
		time: birth + 500,
	});
	expect(legacyMcpGeneration("123.extra.trailing")).toBeNull();
	expect(legacyMcpMatchesBirth(birth + 500, birth)).toBe(true);
	expect(legacyMcpMatchesBirth(birth - 60_000, birth)).toBe(false);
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
				for (let i = 1; i <= 101; i++)
					ins.run(i, 14, 3, null, pbPayload(14, `prompt ${i}`));
				const source = antigravitySource(path, first);
				const recent = (await source.poll())!;
				expect(recent.events.at(-1)?.text).toBe("prompt 101");
				expect(
					(await source.fetch(recent.cursor)).events.map((e) => e.text),
				).toContain("prompt 1");
				expect(await source.poll()).toBeNull();
				ins.run(102, 14, 3, null, pbPayload(14, "new prompt in WAL"));
				expect((await source.poll())?.events.at(-1)).toMatchObject({
					id: `${first}#102`,
					text: "new prompt in WAL",
				});
				db.exec("PRAGMA wal_checkpoint(TRUNCATE)");
				expect((await source.poll())?.events.at(-1)?.id).toBe(`${first}#102`);

				const page = await tailer.read(first, null);
				const fetchImg = await tailer.read(first, page!.cursor);
				const imgEvent = fetchImg!.events[0]!;
				expect(imgEvent.images).toMatchObject([
					{ mediaType: "image/png", bytes: png.length },
				]);
				const img = imgEvent.images![0]!;
				expect(await tailer.image(first, img.id)).toEqual({
					ok: true,
					mediaType: "image/png",
					data: png,
				});
				expect(await tailer.image(second, img.id)).toMatchObject({
					ok: false,
					reason: "not_found",
				});

				const envelopeId = "m_test000001";
				const envelope = `[human operator - Test] test\n— via Pulsar from phone · reply: respond ${envelopeId}`;
				ins.run(103, 14, 3, null, pbPayload(14, envelope, attachment(png)));
				expect(
					(await antigravityImagesByEnvelope(first, new Set([envelopeId]), dir))
						.get(envelopeId)
						?.images[0]?.data.equals(png),
				).toBe(true);
				const alias = join(dir, "alias.db");
				symlinkSync(path, alias);
				expect(
					await antigravitySource(alias, first).image(img.id),
				).toMatchObject({ ok: false, reason: "not_found" });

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
				const result = (id: string, status: number, data: number[]) =>
					Buffer.from([
						32,
						status,
						...emb(5, meta(id)),
						...emb(140, emb(2, [...emb(1, [...Buffer.from("Read")]), ...data])),
					]);
				ins.run(
					200,
					132,
					3,
					Buffer.from(meta("single")),
					result("single", 3, [
						...part("application/pdf", pdf),
						...part("image/png", smallPng),
					]),
				);
				ins.run(
					201,
					132,
					3,
					Buffer.from(meta("failed")),
					result("failed", 7, part("application/pdf", pdf)),
				);
				const selected = await antigravityToolMediaByCall(
					first,
					new Set(["single", "failed"]),
					dir,
				);
				expect([...selected.keys()]).toEqual(["single"]);

				const str = (f: number, v: string) => emb(f, [...Buffer.from(v)]);
				const dialogStep = (dialog: number[]) =>
					Uint8Array.from([8, ...varint(132), 32, 9, ...emb(56, dialog)]);
				ins.run(
					202,
					132,
					9,
					null,
					dialogStep(
						emb(
							21,
							emb(1, [...str(1, "command"), ...str(2, "printf fixture")]),
						),
					),
				);
				expect(antigravityTerminalWait(first, dir)).toEqual({
					step: 202,
					commands: ["printf fixture"],
				});
				db.exec("UPDATE steps SET status=3 WHERE idx=202");
				ins.run(
					203,
					132,
					9,
					null,
					dialogStep(
						emb(
							22,
							emb(1, [
								...str(1, "Pick"),
								...emb(2, str(2, "Green")),
								...emb(2, str(2, "Blue")),
							]),
						),
					),
				);
				expect(antigravityTerminalWait(first, dir)).toBe("Pick (Green / Blue)");
			} finally {
				tailer.close();
				db.close();
			}
		}),
);

test.skipIf(process.platform === "win32")(
	"legacy PID promotion & scan adoption respect birth and managed ACP",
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
			try {
				const rec = daemon.service.registry.get(old.agent.id)!;
				const birth = (await processStart(process.pid))!;
				expect(rec.meta.processStart).toBe(birth);
				rec.createdAt = Date.now() - 100;
				const seen: unknown[] = [];
				daemon.service.events.on("sessionRekey", (e) => seen.push(e));
				const scan = (ids: string[], ps: string) =>
					daemon.service.registry.runScan("antigravity", {
						intervalMs: 1,
						tracksPid: true,
						sessions: () =>
							ids.map((sessionId) => ({
								harness: "antigravity",
								sessionId,
								pid: process.pid,
								cwd: home,
								status: "unknown",
								meta: { processStart: ps },
							})),
					});
				await scan([first, crypto.randomUUID()], birth);
				await scan([first], "other");
				expect(seen).toEqual([]);
				await scan([first], birth);
				expect(seen).toEqual([
					{ from: old.agent.id, to: `antigravity:${first}` },
				]);
				expect(daemon.service.registry.get(managed.agent.id)?.pid).toBe(42_002);
			} finally {
				old.client.close();
				managed.client.close();
			}
		}),
);

test("Antigravity scan adopts proved unknown MCP process", () =>
	withDaemon(async ({ daemon, home }) => {
		const old = await agentClient(
			registration({ harness: "unknown", role: "mcp", cwd: home, pid: 42_001 }),
		);
		const op = await operator();
		try {
			const sent = await op.call<{ message: { id: string } }>("send", {
				to: `agent:${old.agent.id}`,
				body: "Keep unread",
			});
			await daemon.service.registry.runScan("antigravity", {
				intervalMs: 20_000,
				tracksPid: true,
				sessions: () => [
					{
						harness: "antigravity",
						sessionId: first,
						pid: 42_001,
						cwd: home,
						status: "unknown",
						meta: { processStart: "same birth" },
					},
				],
			});
			const id = `antigravity:${first}`;
			expect(await old.client.call("whoami")).toMatchObject({
				agent: { id, registered: true },
				unread: 1,
			});
			expect(daemon.store.receipt(sent.message.id, id)).toBeTruthy();
		} finally {
			op.close();
			old.client.close();
		}
	}));
