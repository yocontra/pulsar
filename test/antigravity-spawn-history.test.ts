import { expect, test } from "bun:test";
import { randomUUID } from "node:crypto";
import { mkdirSync } from "node:fs";
import { createRequire } from "node:module";
import { join } from "node:path";
import { hash } from "../src/harnesses/acp-child-index.ts";
import { antigravityConversations } from "../src/harnesses/antigravity-ident.ts";
import { SessionHistory } from "../src/service/session-history.ts";
import { pbBytes as field } from "./antigravity-harness.ts";
import { withEnv, withTempDir } from "./helpers.ts";
import { createServiceRig } from "./http-harness.ts";
import { agentRecord } from "./subagent-fixtures.ts";
import { acpChildRecord, seedAcpChildren } from "./transcript-builders.ts";

const { DatabaseSync } = createRequire(import.meta.url)(
	"node:sqlite",
) as typeof import("node:sqlite");

test("managed Antigravity history joins successful native calls only to their exact immediate children", () =>
	withTempDir("pulsar-agy-spawn-history-", (home) =>
		withEnv({ HOME: home, PULSAR_HOME: join(home, "pulsar") }, async () => {
			const rig = createServiceRig({ machine: "test" });
			const dbs: InstanceType<typeof DatabaseSync>[] = [];
			try {
				const dir = antigravityConversations();
				mkdirSync(dir, { recursive: true });
				const summary = new DatabaseSync(
					join(dir, "..", "conversation_summaries.db"),
				);
				dbs.push(summary);
				summary.exec(
					"CREATE TABLE conversation_summaries (conversation_id TEXT PRIMARY KEY, parent_conversation_id TEXT, title TEXT, last_modified_time TEXT, status TEXT)",
				);
				const addChild = (parent: string) => {
					const id = randomUUID();
					summary
						.prepare(
							"INSERT INTO conversation_summaries VALUES (?,?,'same name',?,'CASCADE_RUN_STATUS_IDLE')",
						)
						.run(id, parent, new Date().toISOString());
					return id;
				};
				const root = randomUUID();
				const first = addChild(root);
				const second = addChild(root);
				const nested = addChild(first);
				seedAcpChildren("antigravity", root, [
					acpChildRecord(first, { name: "same name" }),
				]);

				const stray = addChild(second);
				const duplicate = addChild(root);
				const failed = addChild(root);
				const duplicateCall = addChild(root);
				const invalid = addChild(root);
				function writer(parent: string, binding: string = parent) {
					const db = new DatabaseSync(join(dir, `${parent}.db`));
					dbs.push(db);
					db.exec(
						"CREATE TABLE trajectory_meta (cascade_id TEXT); CREATE TABLE steps (idx INTEGER PRIMARY KEY, step_type INTEGER, status INTEGER, step_format INTEGER, metadata BLOB, step_payload BLOB)",
					);
					db.prepare("INSERT INTO trajectory_meta VALUES (?)").run(binding);
					return (
						child: string,
						call: string = randomUUID(),
						name = "invoke_subagent",
						status = 3,
					) => {
						const metadata = field(
							4,
							Buffer.concat([field(1, call), field(2, name)]),
						);
						const output =
							"Created the following subagent:\n" +
							JSON.stringify({ conversationId: child }, null, 2);
						const payload = Buffer.concat([
							Buffer.from([32, status]),
							field(5, metadata),
							field(140, field(2, field(1, output))),
						]);
						db.prepare("INSERT INTO steps VALUES (NULL,132,?,0,?,?)").run(
							status,
							metadata,
							payload,
						);
						return call;
					};
				}
				const rootStep = writer(root);
				const firstCall = rootStep(first);
				const secondCall = rootStep(second);
				rootStep(nested); // Only the call inside first is authoritative for nested.
				const nestedCall = writer(first)(nested);
				writer(second, root)(stray); // Mismatched cascade ID.
				rootStep(duplicate);
				rootStep(duplicate);
				rootStep(failed, randomUUID(), "invoke_subagent", 7);
				const colliding = rootStep(duplicateCall);
				rootStep(duplicateCall, colliding, "read_file");
				rootStep(invalid, "not-an-invocation-uuid");
				const agent = rig.seedAgent(
					agentRecord({
						harness: "antigravity",
						sessionId: root,
						cwd: null,
						meta: { acp: "1", acpToolScope: "1" },
					}),
				);
				const list = async (older: boolean) =>
					(await rig.service.subagents.list(agent.id, undefined, older)).items;
				expect((await list(false)).every((r) => r.callId === null)).toBe(true);
				const history = await list(true);
				expect(history).toHaveLength(8);
				const id = (key: string) =>
					`${agent.id}/sub:${key === first ? hash(first) : key}`;
				expect(
					history
						.filter((r) => r.callId)
						.map((r) => [r.id, r.callId, r.parentSubId])
						.sort(),
				).toEqual(
					[
						[id(first), firstCall, null],
						[id(second), secondCall, null],
						[id(nested), nestedCall, id(first)],
					].sort(),
				);
				expect((await list(false)).every((r) => r.callId === null)).toBe(true);
				// A daemon with no live registry rows recovers the same provider family
				// and exact native fallbacks from the saved ACP binding.
				new SessionHistory(rig.store, "test").remember(agent);
				const fresh = createServiceRig({ store: rig.store, machine: "test" });
				try {
					expect(fresh.service.registry.get(agent.id)).toBeUndefined();
					const rows = (await fresh.service.subagents.list(agent.id)).items;
					expect(rows).toHaveLength(history.length);
					expect(
						rows.every(
							(row) =>
								row.archived &&
								row.state === "done" &&
								!row.parentMessageRecipient,
						),
					).toBe(true);
					expect(rows.find((row) => row.id === id(first))?.callId).toBe(
						firstCall,
					);
					expect(rows.find((row) => row.id === id(second))?.callId).toBe(
						secondCall,
					);
					expect(await fresh.service.subagents.row(id(second))).toBeUndefined();
				} finally {
					fresh.close();
				}
			} finally {
				rig.close();
				for (const db of dbs) db.close();
			}
		}),
	));
