import { expect, test } from "bun:test";
import {
	mkdirSync,
	mkdtempSync,
	rmSync,
	symlinkSync,
	writeFileSync,
} from "node:fs";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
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
import { agentClient, operator, registration, startDaemon } from "./helpers.ts";

const first = "11111111-1111-4111-8111-111111111111";
const second = "22222222-2222-4222-8222-222222222222";
const root = "/home/test/.gemini/antigravity-cli";
const logLine = (id: string) =>
	`I1124 22:01:02.345678 122 server.go:1287] Starting conversation update stream for ${id}`;

test("closed native sessions can be looked up by their exact conversation id", async () => {
	const root = mkdtempSync(join(tmpdir(), "pulsar-agy-history-"));
	const conversations = join(root, "conversations");
	mkdirSync(conversations);
	const { DatabaseSync } = createRequire(import.meta.url)(
		"node:sqlite",
	) as typeof import("node:sqlite");
	const db = new DatabaseSync(join(conversations, `${first}.db`));
	try {
		db.exec("CREATE TABLE trajectory_meta(cascade_id TEXT)");
		db.prepare("INSERT INTO trajectory_meta VALUES (?)").run(second);
		expect(await readAntigravitySession(first, conversations)).toBeNull();
		expect(
			await readAntigravitySession(`../${first}`, conversations),
		).toBeNull();
		db.prepare("UPDATE trajectory_meta SET cascade_id = ?").run(first);
		expect(await readAntigravitySession(first, conversations)).toEqual({
			cwd: null,
			lastSeen: expect.any(Number),
		});
		const summaries = new DatabaseSync(join(root, "conversation_summaries.db"));
		try {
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
			expect(await readAntigravitySession(first, conversations)).toEqual({
				cwd: "/workspace/my project",
				name: "Saved work",
				lastSeen: 1795585961955,
			});
			expect(await readAntigravitySession(second, conversations)).toBeNull();
		} finally {
			summaries.close();
		}
	} finally {
		db.close();
		rmSync(root, { recursive: true, force: true });
	}
});

test("Antigravity uses only its open conversation databases and own CLI log", () => {
	expect(antigravityIdent.matchProcess("/opt/bin/agy --continue")).toBe(true);
	expect(antigravityIdent.matchProcess("node --label agy")).toBe(false);
	for (const args of [
		"agy models",
		"agy acp",
		"agy agentapi send-message",
		"agy remote-control start",
		"agy mic-serve",
	])
		expect(nativeAntigravityProcess(args)).toBe(false);
	expect(nativeAntigravityProcess("agy --remote-control")).toBe(true);
	const conversations = `${root}/conversations`;
	const log = `${root}/log/cli-20261124_220102.log`;
	const newerLog = `${root}/log/cli-20261124_235500.log`;
	expect(
		antigravityFiles(
			`fcwd\nn/project\nf1\nn${log}\nf2\nn${log}\nf3\nn${conversations}/${first}.db\nf4\nn${conversations}/${second}.db\nf5\nn/unrelated/${first}.db`,
			conversations,
		),
	).toEqual({ cwd: "/project", sessions: [first, second], presence: [], log });
	expect(
		antigravityFiles(
			`fcwd\nn/project\nf1\nn${log}\nf2\nn${newerLog}\nf3\nn${conversations}/${first}.db`,
			conversations,
		),
	).toEqual({
		cwd: "/project",
		sessions: [first],
		presence: [],
		log: newerLog,
	});
	expect(
		antigravityActiveConversation(
			`${logLine(first)}\n${logLine(second)}\n${logLine(first)} untrusted trailing text`,
		),
	).toBe(second);
});

test("the Antigravity scan can verify native PIDs when the all-argv snapshot fails", async () => {
	const unavailable = async () => null;
	const commands: string[][] = [];
	const run = async (_cmd: string, args: string[]) => {
		commands.push(args);
		const stdout =
			args[0] === "-axo"
				? " 130 /opt/bin/agy\n 131 agy\n 132 /opt/bin/not-agy\n 133 node\n"
				: args[3]?.includes("lstart")
					? " 130 55 Tue Nov 24 01:02:03 2026 /opt/bin/agy --continue\n 131 56 Tue Nov 24 01:02:03 2026 agy acp\n"
					: " 130 55 /opt/bin/agy --continue\n 131 56 agy acp\n";
		return { stdout, ok: true, code: 0, timedOut: false, error: null };
	};
	const empty = async () => new Map();
	const found = await nativeAntigravityProcesses(unavailable, run, empty);
	expect(found.processes).toEqual([
		{ pid: 130, ppid: 55, args: "/opt/bin/agy --continue" },
	]);
	expect(commands).toEqual([
		["-axo", "pid=,comm="],
		["-p", "130,131", "-o", "pid=,ppid=,args="],
	]);
	await expect(
		nativeAntigravityProcesses(
			unavailable,
			async () => ({
				stdout: "",
				ok: false,
				code: null,
				timedOut: true,
				error: "timeout",
			}),
			empty,
		),
	).rejects.toThrow("targeted ps names: timed out");
	commands.length = 0;
	const observedAt = Date.parse("2026-11-29T00:00:00Z");
	expect(
		await nativeAntigravityProcesses(
			unavailable,
			run,
			async () => new Map([[130, { sessionId: first, observedAt }]]),
			[131],
		),
	).toEqual({
		processes: [
			{
				...found.processes[0]!,
				presence: { sessionId: first, birth: "Tue Nov 24 01:02:03 2026" },
			},
		],
		partial: true,
	});
	expect(commands).toEqual([
		["-p", "131,130", "-o", "pid=,ppid=,lstart=,args="],
	]);
	const active = `${root}/presence/${first}.lock`;
	const ambiguous = `${root}/presence/${second}.lock`;
	expect(
		parseAntigravityPresenceOwners(
			`p130\nn${active}\np131\nn${active}\nn${ambiguous}\np133\nn/tmp/${first}.lock`,
			[active, ambiguous],
		),
	).toEqual(new Map([[130, first]]));
});

test("the wake verifier asks ps for only the addressed native PID", async () => {
	let argv = "/opt/bin/agy --continue";
	const requests: string[][] = [];
	const run = async (_command: string, args: string[]) => {
		requests.push(args);
		return { ok: true, stdout: argv, code: 0, timedOut: false, error: null };
	};
	expect(await nativeAntigravityPid(19, run)).toBe(true);
	expect(requests).toEqual([["-p", "19", "-o", "args="]]);
	argv = "agy acp --stdio";
	expect(await nativeAntigravityPid(19, run)).toBe(false);
	expect(await nativeAntigravityPid(-1, run)).toBe(false);
	expect(requests).toHaveLength(2);
});

test("Antigravity detects an open conversation in a different native store", async () => {
	const local = "/home/local/.gemini/antigravity-cli";
	const foreign = "/home/scratch/.gemini/antigravity-cli";
	const conversations = join(local, "conversations");
	const foreignLock = `f80\nn${foreign}/presence/${first}.lock`;
	expect(await antigravitySession(foreignLock, conversations)).toMatchObject({
		sessionId: null,
		foreignStore: true,
	});
	for (const localEvidence of [
		`f81\nn${local}/presence/${second}.lock`,
		`f81\nn${local}/conversations/${second}.db`,
		`f2\nn${local}/log/cli-20261124_220102.log`,
		`f81\nn/home/other/.gemini/antigravity-cli/presence/${first}.lock`,
	]) {
		expect(
			(
				await antigravitySession(
					`${foreignLock}\n${localEvidence}`,
					conversations,
				)
			).foreignStore,
		).toBeUndefined();
	}
	expect(
		(
			await antigravitySession(
				`f80\nn/work/presence/${first}.lock`,
				conversations,
			)
		).foreignStore,
	).toBeUndefined();
});

test("an idle Antigravity session can close its database and keep its own log open", async () => {
	const dir = mkdtempSync(join(tmpdir(), "pulsar-agy-idle-"));
	try {
		const db = join(dir, "conversations");
		mkdirSync(db);
		mkdirSync(join(dir, "log"));
		const log = join(dir, "log", "cli-20261124_220102.log");
		writeFileSync(log, logLine(first));
		const fds = `fcwd\nn/work\nf2\nn${log}`;
		expect((await antigravitySession(fds, db)).sessionId).toBeNull();
		writeFileSync(join(db, `${first}.db`), "");
		expect((await antigravitySession(fds, db)).sessionId).toBe(first);
		expect(
			(await antigravitySession(`${fds}\nf3\nn${db}/${second}.db`, db))
				.sessionId,
		).toBeNull();
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});

test("Legacy MCP generations are matched to their process birth, not just a reused PID", () => {
	const birth = 1_700_000_000_000;
	expect(legacyMcpGeneration(`123.${(birth + 500).toString(36)}`)).toEqual({
		pid: 123,
		time: birth + 500,
	});
	expect(legacyMcpGeneration("123.extra.trailing")).toBeNull();
	expect(legacyMcpMatchesBirth(birth + 500, birth)).toBe(true);
	expect(legacyMcpMatchesBirth(birth - 60_000, birth)).toBe(false);
	expect(legacyMcpMatchesBirth(birth + 60_000, birth)).toBe(false);
});

function variable(value: number): number[] {
	const bytes: number[] = [];
	while (value >= 128) {
		bytes.push((value % 128) | 128);
		value = Math.floor(value / 128);
	}
	return [...bytes, value];
}
function embedded(field: number, bytes: number[]) {
	return [...variable(field * 8 + 2), ...variable(bytes.length), ...bytes];
}
function payload(type: number, text: string, media: number[] = []) {
	const time = embedded(5, embedded(1, [8, ...variable(1_700_000_000)]));
	return Uint8Array.from([
		...time,
		...embedded(type === 14 ? 19 : 20, [
			...embedded(type === 14 ? 2 : 1, [...Buffer.from(text)]),
			...embedded(3, [...Buffer.from("private auxiliary text")]),
			...media,
		]),
	]);
}

test("Antigravity reads history and only polls when SQLite or its WAL changes", async () => {
	const dir = mkdtempSync(join(tmpdir(), "pulsar-agy-test-"));
	const path = join(dir, "conversation.db");
	const { DatabaseSync } = createRequire(import.meta.url)(
		"node:sqlite",
	) as typeof import("node:sqlite");
	const db = new DatabaseSync(path);
	try {
		db.exec(
			"PRAGMA journal_mode=WAL; CREATE TABLE steps(idx INTEGER PRIMARY KEY, step_type INTEGER, step_format INTEGER, step_payload BLOB)",
		);
		const insert = db.prepare("INSERT INTO steps VALUES (?, ?, ?, ?)");
		for (let idx = 0; idx <= 100; idx++)
			insert.run(idx, 14, 0, payload(14, `prompt ${idx}`));
		insert.run(101, 15, 0, payload(15, "visible response"));
		insert.run(102, 15, 0, Uint8Array.of(255));
		const source = antigravitySource(path, first);
		const recent = (await source.poll())!;
		expect(recent.events.at(-1)).toMatchObject({
			role: "assistant",
			text: "visible response",
			ts: 1_700_000_000_000,
		});
		expect(
			(await source.fetch(recent.cursor)).events.map((event) => event.text),
		).toEqual(["prompt 0", "prompt 1", "prompt 2"]);
		expect(await source.poll()).toBeNull();
		expect(await source.fetch(null)).toEqual(recent);
		insert.run(103, 14, 0, payload(14, "new prompt in WAL"));
		expect((await source.poll())?.events.at(-1)).toMatchObject({
			id: `${first}#103`,
			text: "new prompt in WAL",
		});
		expect(await source.poll()).toBeNull();
		db.exec("PRAGMA wal_checkpoint(TRUNCATE)");
		expect((await source.poll())?.events.at(-1)?.id).toBe(`${first}#103`);
		expect(await source.poll()).toBeNull();
	} finally {
		db.close();
		rmSync(dir, { recursive: true, force: true });
	}
});

test.skipIf(process.platform === "win32")(
	"Antigravity serves inline user images from the exact source step",
	async () => {
		const dir = mkdtempSync(join(tmpdir(), "pulsar-agy-image-"));
		const path = join(dir, `${first}.db`);
		const { DatabaseSync } = createRequire(import.meta.url)(
			"node:sqlite",
		) as typeof import("node:sqlite");
		const db = new DatabaseSync(path);
		const png = Buffer.concat([
			Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
			Buffer.alloc(300_000, 7),
		]);
		const attachment = (bytes: Buffer, claimed = "image/png") =>
			embedded(9, [
				...embedded(1, [...Buffer.from(claimed)]),
				...embedded(5, [...Buffer.from("/should/never/read.png")]),
				...embedded(2, [...bytes]),
			]);
		const native = antigravitySource(path, first);
		const other = antigravitySource(path, second);
		const tailer = new TranscriptTailer({
			resolve: async (id) => ({
				source: id === first ? native : other,
				parse: () => [],
			}),
		});
		try {
			db.exec(
				"CREATE TABLE steps(idx INTEGER PRIMARY KEY, step_type INTEGER, step_format INTEGER, step_payload BLOB); CREATE TABLE trajectory_meta(cascade_id TEXT)",
			);
			db.prepare("INSERT INTO trajectory_meta VALUES (?)").run(first);
			const insert = db.prepare("INSERT INTO steps VALUES (?, ?, ?, ?)");
			insert.run(
				0,
				14,
				0,
				payload(14, "", [...attachment(png, "image/gif"), ...attachment(png)]),
			);
			insert.run(1, 15, 0, payload(15, "answer"));
			const page = await tailer.read(first, null);
			const event = page?.events[0];
			expect(event).toMatchObject({
				role: "user",
				text: "",
				images: [
					{
						mediaType: "image/png",
						bytes: png.length,
					},
				],
			});
			const img = event!.images![0]!;
			expect(img.id).toMatch(/#0#img1-[a-f0-9]{64}$/);
			expect(img.url).toContain(encodeURIComponent(img.id));
			expect(await tailer.image(first, img.id)).toEqual({
				ok: true,
				mediaType: "image/png",
				data: png,
			});
			expect(await tailer.image(second, img.id)).toMatchObject({
				ok: false,
				reason: "not_found",
			});
			expect(
				await tailer.image(second, img.id.replace(first, second)),
			).toMatchObject({ ok: false, reason: "not_found" });
			expect(
				await tailer.image(first, img.id.replace("#0#", "#1#")),
			).toMatchObject({ ok: false, reason: "not_found" });
			const envelopeId = "m_test000001";
			const envelope = `[human operator - Test] test image\n— via Pulsar from phone · reply: respond ${envelopeId}`;
			const candidates = new Set([envelopeId]);
			insert.run(2, 14, 0, payload(14, envelope, attachment(png)));
			expect(
				(await antigravityImagesByEnvelope(first, candidates, dir)).get(
					envelopeId,
				),
			).toEqual({
				text: envelope,
				images: [{ data: png, mediaType: "image/png" }],
			});
			expect(
				(await antigravityImagesByEnvelope(second, candidates, dir)).size,
			).toBe(0);
			// Never associate a replay frame if another turn repeats its ID, even without media.
			insert.run(3, 14, 0, payload(14, envelope));
			expect(
				(await antigravityImagesByEnvelope(first, candidates, dir)).size,
			).toBe(0);

			db.prepare("DELETE FROM steps WHERE idx = 3").run();
			db.prepare(`WITH RECURSIVE overflow(idx) AS (
				VALUES (3) UNION ALL SELECT idx + 1 FROM overflow WHERE idx < 4098
			)
			INSERT INTO steps SELECT idx, 14, 0, ? FROM overflow`).run(
				payload(14, "another prompt"),
			);
			expect(
				(await antigravityImagesByEnvelope(first, candidates, dir)).size,
			).toBe(0);

			const alias = join(dir, "alias.db");
			symlinkSync(path, alias);
			expect(await antigravitySource(alias, first).image(img.id)).toMatchObject(
				{ ok: false, reason: "not_found" },
			);
			db.prepare("UPDATE steps SET step_payload = ? WHERE idx = 0").run(
				payload(14, "replacement", [
					...attachment(png, "image/gif"),
					...attachment(png.subarray(0, -1)),
				]),
			);
			expect(await tailer.image(first, img.id)).toMatchObject({
				ok: false,
				reason: "not_found",
			});
		} finally {
			tailer.close();
			db.close();
			rmSync(dir, { recursive: true, force: true });
		}
	},
);

test.skipIf(process.platform === "win32")(
	"a legacy PID-only connection follows only its proved conversation promotion",
	async () => {
		const { daemon, cleanup, home } = await startDaemon();
		const { client, agent } = await agentClient(
			registration({
				harness: "antigravity",
				role: "mcp",
				pid: process.pid,
				sessionId: null,
				cwd: home,
				meta: { processStart: "untrusted" },
			}),
		);
		try {
			const old = daemon.service.registry.get(agent.id)!;
			const birth = await processStart(process.pid);
			expect(birth).toBeTruthy();
			expect(old.meta.processStart).toBe(birth!);
			old.createdAt = Date.now() - 100;
			const seen: unknown[] = [];
			daemon.service.events.on("sessionRekey", (event) => seen.push(event));
			const scan = (ids: string[], processStart: string) =>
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
							meta: { processStart },
						})),
				});
			await scan([first, second], birth!);
			expect(seen).toEqual([]);
			await scan([first], "other process");
			expect(seen).toEqual([]);
			await scan([first], birth!);
			expect(seen).toEqual([{ from: old.id, to: `antigravity:${first}` }]);
			expect(daemon.service.registry.find(old.id)).toBeUndefined();
			await scan([second], birth!);
			expect(seen).toHaveLength(1);
		} finally {
			client.close();
			await daemon.stop();
			cleanup();
		}
	},
);
test("Antigravity scan adopts a proved MCP process and leaves managed ACP registrations alone", async () => {
	const { daemon, cleanup, home } = await startDaemon();
	const old = await agentClient(
		registration({ harness: "unknown", role: "mcp", cwd: home, pid: 42_001 }),
	);
	const anonymous = await agentClient(
		registration({ harness: "unknown", role: "mcp", cwd: home, pid: null }),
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
	const operatorClient = await operator();
	try {
		await managed.client.call("set_status", { status: "busy" });
		const sent = await operatorClient.call<{ message: { id: string } }>(
			"send",
			{ to: `agent:${old.agent.id}`, body: "Keep this unread" },
		);
		const scan = (sessionId: string) =>
			daemon.service.registry.runScan("antigravity", {
				intervalMs: 20_000,
				tracksPid: true,
				sessions: () => [
					{
						harness: "antigravity",
						sessionId,
						pid: 42_001,
						cwd: home,
						status: "unknown",
						meta: { processStart: "same birth" },
					},
				],
			});
		await scan(first);
		await scan("pid:42001");
		const id = `antigravity:${first}`;
		expect(await old.client.call("whoami")).toMatchObject({
			agent: { id, registered: true },
			unread: 1,
		});
		expect(daemon.store.receipt(sent.message.id, id)).toBeTruthy();
		expect(daemon.service.registry.get(old.agent.id)).toBeUndefined();
		expect(daemon.service.registry.get(anonymous.agent.id)?.harness).toBe(
			"unknown",
		);
		expect(daemon.service.registry.get(managed.agent.id)?.status).toBe("busy");
		const switched = "af53a6d5-ed67-4901-a54e-c9d1941999d5";
		// The next scan starts after the canonical registration.
		daemon.service.registry.get(id)!.createdAt = Date.now() - 1;
		await daemon.service.registry.runScan("antigravity", {
			intervalMs: 20_000,
			tracksPid: true,
			sessions: (pids) => {
				expect(pids).toContain(42_001);
				expect(pids).not.toContain(42_002);
				return { sessions: [], partial: true };
			},
		});
		expect(daemon.service.registry.get(id)?.status).toBe("unknown");
		await scan(switched);
		expect(await old.client.call("whoami")).toMatchObject({
			agent: { id: `antigravity:${switched}` },
		});
		expect(daemon.service.registry.get(id)).toBeUndefined();
	} finally {
		operatorClient.close();
		old.client.close();
		anonymous.client.close();
		managed.client.close();
		await daemon.stop();
		cleanup();
	}
});

test("Antigravity tool attachments require the exact public result, session, and unchanged digest", async () => {
	const dir = mkdtempSync(join(tmpdir(), "pulsar-agy-tool-media-"));
	const path = join(dir, `${first}.db`);
	const { DatabaseSync } = createRequire(import.meta.url)(
		"node:sqlite",
	) as typeof import("node:sqlite");
	const db = new DatabaseSync(path);
	const pdf = Buffer.from(SAMPLE_PDF),
		png = Buffer.from(PNG_BASE64, "base64");
	const meta = (id: string) => [
		...embedded(1, [8, ...variable(1_700_000_000)]),
		...embedded(4, [
			...embedded(1, [...Buffer.from(id)]),
			...embedded(2, [...Buffer.from("read_file")]),
			...embedded(3, [
				...Buffer.from(
					JSON.stringify({ Path: "/work/docs/Project guide.pdf" }),
				),
			]),
		]),
	];
	const part = (mime: string, bytes: Buffer) =>
		embedded(4, [
			...embedded(1, [...Buffer.from(mime)]),
			...embedded(2, [...bytes]),
		]);
	const result = (id: string, status: number, data: number[]) =>
		Buffer.from([
			32,
			status,
			...embedded(5, meta(id)),
			...embedded(
				140,
				embedded(2, [...embedded(1, [...Buffer.from("Read result")]), ...data]),
			),
		]);
	try {
		db.exec(
			"CREATE TABLE trajectory_meta(cascade_id TEXT); CREATE TABLE steps(idx INTEGER PRIMARY KEY, step_type INTEGER, step_format INTEGER, metadata BLOB, step_payload BLOB)",
		);
		db.prepare("INSERT INTO trajectory_meta VALUES (?)").run(first);
		const insert = db.prepare("INSERT INTO steps VALUES (?, 132, 0, ?, ?)");
		const parts = [
			...part("application/pdf", pdf),
			...part("image/png", png),
			...part("image/png", pdf),
			...part("application/pdf", Buffer.from("%PDF-1.7\ntruncated")),
			...embedded(6, part("application/pdf", pdf)),
		];
		insert.run(4, Buffer.from(meta("read")), result("read", 3, parts));
		insert.run(5, Buffer.from(meta("failed")), result("failed", 7, parts));
		insert.run(
			6,
			Buffer.from(meta("ambiguous")),
			result("ambiguous", 3, parts),
		);
		insert.run(7, Buffer.from(meta("ambiguous")), result("ambiguous", 3, []));
		insert.run(
			8,
			Buffer.from(meta("single")),
			result("single", 3, part("application/pdf", pdf)),
		);
		const source = antigravitySource(path, first);
		const events = (await source.fetch(null)).events;
		const read = events.find((e) => e.tool?.callId === "read")!;
		expect(read.documents).toHaveLength(1);
		expect(read.documents![0]?.name).toBeUndefined();
		expect(
			events.find((e) => e.tool?.callId === "single")?.documents?.[0]?.name,
		).toBe("Project guide.pdf");
		expect(read.images).toHaveLength(1);
		expect(
			events.find((e) => e.tool?.callId === "failed")?.documents,
		).toBeUndefined();
		const id = read.documents![0]!.id;
		expect(await source.image(id)).toEqual({
			ok: true,
			data: pdf,
			mediaType: "application/pdf",
		});
		expect(await source.image(read.images![0]!.id)).toEqual({
			ok: true,
			data: png,
			mediaType: "image/png",
		});
		const other = antigravitySource(path, second);
		expect(await other.image(id.replace(first, second))).toEqual({
			ok: false,
			reason: "not_found",
		});
		const selected = await antigravityToolMediaByCall(
			first,
			new Set(["read", "failed", "ambiguous"]),
			dir,
		);
		expect([...selected.keys()]).toEqual(["read"]);
		expect(selected.get("read")?.media.map((m) => m.data)).toEqual([pdf, png]);
		db.prepare("UPDATE steps SET step_payload = ? WHERE idx = 4").run(
			result("read", 3, [
				...part("application/pdf", Buffer.from("%PDF-1.7\nchanged\n%%EOF")),
				...part("image/png", png),
			]),
		);
		expect(await source.image(id)).toEqual({ ok: false, reason: "not_found" });
		db.prepare("INSERT INTO trajectory_meta VALUES (?)").run(second);
		expect(await source.image(read.images![0]!.id)).toEqual({
			ok: false,
			reason: "not_found",
		});
		expect(
			(await antigravityToolMediaByCall(first, new Set(["read"]), dir)).size,
		).toBe(0);
	} finally {
		db.close();
		rmSync(dir, { recursive: true, force: true });
	}
});

test("native attention follows the selected session's pending terminal dialog", () => {
	const dir = mkdtempSync(join(tmpdir(), "pulsar-agy-dialog-"));
	const { DatabaseSync } = createRequire(import.meta.url)(
		"node:sqlite",
	) as typeof import("node:sqlite");
	const db = new DatabaseSync(join(dir, `${first}.db`));
	const str = (field: number, value: string) =>
		embedded(field, [...Buffer.from(value)]);
	const step = (dialog: number[]) =>
		Uint8Array.from([8, ...variable(132), 32, 9, ...embedded(56, dialog)]);
	try {
		db.exec(
			"CREATE TABLE trajectory_meta(cascade_id TEXT); CREATE TABLE steps(idx INTEGER PRIMARY KEY,step_type INTEGER,status INTEGER,step_format INTEGER,step_payload BLOB)",
		);
		db.prepare("INSERT INTO trajectory_meta VALUES (?)").run(first);
		const insert = db.prepare("INSERT INTO steps VALUES(?,132,9,0,?)");
		insert.run(
			1,
			step(
				embedded(
					21,
					embedded(1, [...str(1, "command"), ...str(2, "printf fixture")]),
				),
			),
		);
		expect(antigravityTerminalWait(first, dir)).toEqual({
			step: 1,
			commands: ["printf fixture"],
		});
		db.exec("UPDATE steps SET status=3");
		expect(antigravityTerminalWait(first, dir)).toBeNull();
		insert.run(
			2,
			step(
				embedded(
					22,
					embedded(1, [
						...str(1, "Pick a marker"),
						...embedded(2, str(2, "Green")),
						...embedded(2, str(2, "Blue")),
					]),
				),
			),
		);
		expect(antigravityTerminalWait(first, dir)).toBe(
			"Pick a marker (Green / Blue)",
		);
		insert.run(
			3,
			step(
				embedded(
					21,
					embedded(1, [...str(1, "read_file"), ...str(2, "/outside/test.txt")]),
				),
			),
		);
		expect(antigravityTerminalWait(first, dir)).toBe(
			"Read file? /outside/test.txt",
		);
		db.prepare("UPDATE trajectory_meta SET cascade_id=?").run(second);
		expect(antigravityTerminalWait(first, dir)).toBeNull();
		db.prepare("UPDATE trajectory_meta SET cascade_id=?").run(first);
		db.exec("INSERT INTO steps VALUES(4,15,3,0,NULL)");
		expect(antigravityTerminalWait(first, dir)).toBeNull();
		// A dialog stays visible next to parallel tool calls in any state: a
		// sibling that finished first does not answer the dialog.
		db.exec("DELETE FROM steps");
		insert.run(
			10,
			step(
				embedded(
					21,
					embedded(1, [...str(1, "command"), ...str(2, "printf parallel")]),
				),
			),
		);
		db.exec("INSERT INTO steps VALUES(9,132,3,0,NULL)");
		db.exec("INSERT INTO steps VALUES(12,132,11,0,NULL)");
		for (const status of [1, 2, 3, 7, 8, 11]) {
			db.prepare("INSERT OR REPLACE INTO steps VALUES(11,132,?,0,NULL)").run(
				status,
			);
			expect(antigravityTerminalWait(first, dir)).toEqual({
				step: 10,
				commands: ["printf parallel"],
			});
		}
		// Once answered, the step leaves WAITING and the dialog is gone.
		db.exec("UPDATE steps SET status=2 WHERE idx=10");
		expect(antigravityTerminalWait(first, dir)).toBeNull();
	} finally {
		db.close();
		rmSync(dir, { recursive: true, force: true });
	}
});

test("antigravitySession resolves root DB when log hints at a verified subagent and collects higher-FD logs", async () => {
	const dir = mkdtempSync(join(tmpdir(), "pulsar-agy-subhint-"));
	try {
		const { DatabaseSync } = createRequire(import.meta.url)(
			"node:sqlite",
		) as typeof import("node:sqlite");
		const conversations = join(dir, "conversations");
		const logDir = join(dir, "log");
		mkdirSync(conversations);
		mkdirSync(logDir);
		const oldLog = join(logDir, "cli-20261209_100000.log");
		const newLog = join(logDir, "cli-20261210_110000.log");
		writeFileSync(oldLog, logLine(first));
		writeFileSync(newLog, logLine(second));

		// Higher FD (f7) newer log still wins over f1 older log.
		const files = antigravityFiles(
			`fcwd\nn/work\nf1\nn${oldLog}\nf7\nn${newLog}\nf8\nn${conversations}/${first}.db`,
			conversations,
		);
		expect(files.log).toBe(newLog);

		// Link `second` as a child of `first` in conversation_summaries.db.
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

		writeFileSync(join(conversations, `${first}.db`), "");
		writeFileSync(join(conversations, `${second}.db`), "");

		// Even with only root DB open and subagent hint in log, resolves back to root.
		expect(
			(
				await antigravitySession(
					`fcwd\nn/work\nf7\nn${newLog}\nf8\nn${conversations}/${first}.db`,
					conversations,
				)
			).sessionId,
		).toBe(first);

		// Even when both root and child DBs are open and log tracks child, resolves to root.
		expect(
			(
				await antigravitySession(
					`fcwd\nn/work\nf7\nn${newLog}\nf8\nn${conversations}/${first}.db\nf9\nn${conversations}/${second}.db`,
					conversations,
				)
			).sessionId,
		).toBe(first);
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});

test("antigravityLogCandidates prioritizes FD 1/2 stdio logs over higher-FD newer logs", () => {
	const root = "/home/.gemini/antigravity-cli";
	const conversations = `${root}/conversations`;
	const ownLog = `${root}/log/cli-20261209_120010.log`;
	const secondStdioLog = `${root}/log/cli-20261209_125458.log`;
	const newerSharedLog = `${root}/log/cli-20261210_131555.log`;
	expect(
		antigravityLogCandidates(
			`f1\nn${ownLog}\nf2\nn${secondStdioLog}\nf105\nn${newerSharedLog}`,
			conversations,
		),
	).toEqual([secondStdioLog, ownLog, newerSharedLog]);
});
