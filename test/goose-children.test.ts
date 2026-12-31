import { expect, test } from "bun:test";
import { mkdir, mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import type { ClientConnection, SessionUpdate } from "@agentclientprotocol/sdk";
import { AcpAddressedChildren } from "../src/harnesses/acp-addressed-children.ts";
import { hash } from "../src/harnesses/acp-child-index.ts";
import { AcpChildren } from "../src/harnesses/acp-children.ts";
import { gooseManagedChildren } from "../src/harnesses/goose-children.ts";
import { GooseDelegates } from "../src/harnesses/goose-delegates.ts";
import type { Agent } from "../src/types.ts";
import { gooseUsagePath } from "../src/usage/goose.ts";
import { restoreEnv } from "./helpers.ts";

test("Goose binds completed delegates to live owner and exposes public native messages", async () => {
	const dir = await mkdtemp(join(tmpdir(), "pulsar-goose-child-"));
	const old = process.env.GOOSE_PATH_ROOT;
	const oldHome = process.env.PULSAR_HOME;
	process.env.GOOSE_PATH_ROOT = dir;
	process.env.PULSAR_HOME = dir;
	const [root, child, sibling, other, foreign] = [
		"20261201_1",
		"20261201_2",
		"20261201_3",
		"20261201_4",
		"20261201_5",
	];
	await mkdir(dirname(gooseUsagePath()), { recursive: true });
	const db = new DatabaseSync(gooseUsagePath());
	try {
		db.exec(`CREATE TABLE sessions(id TEXT PRIMARY KEY,parent_session_id TEXT,session_type TEXT,working_dir TEXT,name TEXT,user_set_name INTEGER,description TEXT,created_at TEXT,updated_at TEXT);
		CREATE TABLE messages(id INTEGER PRIMARY KEY,role TEXT,session_id TEXT,metadata_json TEXT,content_json TEXT,created_timestamp INTEGER)`);
		const add = db.prepare(
			"INSERT INTO sessions VALUES(?,?,?,?,?,?,'',CURRENT_TIMESTAMP,CURRENT_TIMESTAMP)",
		);
		// One transaction: each insert alone is one disk sync, which is slow on Windows.
		db.exec("BEGIN");
		for (const [id, parent] of [
			[root, null],
			[other, null],
			[child, root],
			[sibling, root],
			[foreign, other],
		] as const)
			add.run(
				id,
				parent,
				parent ? "sub_agent" : "acp",
				dir,
				id === sibling ? "Kept name" : "Delegated task",
				Number(id === sibling),
			);
		const insert = db.prepare("INSERT INTO messages VALUES(NULL,?,?,?,?,0)");
		const text = (id: string, body: string, userVisible: boolean) =>
			insert.run(
				"user",
				id,
				JSON.stringify({ userVisible }),
				JSON.stringify([{ type: "text", text: body }]),
			);
		text(child, `Subagent ID: ${child}\n\nReview database`, true);
		text(child, "hidden context", false);
		text(sibling, "private sibling", true);
		db.exec("COMMIT");

		const agent = { sessionId: root, harness: "goose", cwd: dir } as Agent;
		const driver = gooseManagedChildren.subagents!;
		const listed = await driver.list(agent);
		expect(listed.map((r) => r.name).sort()).toEqual([
			"Kept name",
			"Review database",
		]);
		const selected = listed.find((r) => r.sessionId === child)!;
		expect(selected).toMatchObject({ key: hash(child), historyOnly: true });
		const source = (await driver.transcript!(agent, selected))?.source;
		if (source?.kind !== "poll") throw Error("Missing native Goose transcript");
		expect((await source.fetch(null)).events.map((e) => e.text)).toEqual([
			`Subagent ID: ${child}\n\nReview database`,
		]);
		expect(await driver.list({ ...agent, cwd: dirname(dir) })).toBeEmpty();
		expect(
			await driver.transcript!(agent, {
				...selected,
				key: hash(foreign),
				sessionId: foreign,
			}),
		).toBeNull();

		// More children than the list can hold. The new one must stay.
		const many = db.prepare(
			"INSERT INTO sessions VALUES(?,?,'sub_agent',?,'Many',1,'',?,?)",
		);
		db.exec("BEGIN");
		for (let n = 100; n < 310; n++) {
			const at = n === 309 ? "2999-01-01 00:00:00" : "2020-01-01 00:00:00";
			many.run(`20200101_${n}`, root, dir, at, at);
		}
		db.exec("COMMIT");
		const kept = await driver.list(agent);
		expect(kept).toHaveLength(200);
		expect(kept.map((r) => r.sessionId)).toContain("20200101_309");
		db.exec("DELETE FROM sessions WHERE name='Many'");

		await mkdir(join(dir, "acp"), { recursive: true });
		const children = new AcpChildren("goose", root, () => {});
		const calls: string[] = [];
		const connection = {
			agent: {
				request: async (method: string, p: { sessionId: string }) => {
					calls.push(`${method} ${p.sessionId}`);
					throw {
						code: -32603,
						data: "Error getting agent reply: session already has an active turn",
					};
				},
			},
		} as unknown as ClientConnection;
		const addressed = new AcpAddressedChildren(
			root,
			children,
			connection,
			dir,
			[],
			false,
			true,
		);
		const observer = new GooseDelegates(root, dir, (p, id, title) =>
			addressed.registerResident(p, id, title),
		);
		const idle = {
			sessionUpdate: "session_info_update",
			_meta: { goose: { activeRunId: null } },
		} as SessionUpdate;
		const start = {
			sessionUpdate: "tool_call",
			toolCallId: "call",
			title: "Run",
			_meta: {
				goose: { toolCall: { extensionName: "summon", toolName: "delegate" } },
			},
		} as SessionUpdate;
		const finish = {
			sessionUpdate: "tool_call_update",
			toolCallId: "call",
			status: "completed",
			_meta: { goose: { subagentSessionId: child } },
		} as SessionUpdate;
		for (const [s, u] of [
			[root, finish],
			[root, idle],
			[root, start],
			[other, finish],
			[root, idle],
		] as const)
			await observer.observe(s, u);
		expect(children.announced(child)).toBeFalse();
		await observer.observe(root, finish);
		await observer.observe(root, idle);
		expect(children.announced(child)).toBeFalse();
		insert.run(
			"user",
			root,
			JSON.stringify({
				userVisible: false,
				operations: { foreground_subagent: { delivered: child } },
			}),
			"[]",
		);
		await observer.observe(root, idle);
		expect(children.ownedBy(child, root)).toBeTrue();
		expect(children.announced(sibling)).toBeFalse();
		const receipts: unknown[][] = [];
		await addressed.prompt(child, "m_once", "private", undefined, (...r) =>
			receipts.push(r),
		);
		expect(calls).toEqual([`session/prompt ${child}`]);
		expect(receipts).toEqual([[false, false, true]]);
		await children.flush();
	} finally {
		db.close();
		restoreEnv("PULSAR_HOME", oldHome);
		restoreEnv("GOOSE_PATH_ROOT", old);
		await rm(dir, { recursive: true, force: true });
	}
});
