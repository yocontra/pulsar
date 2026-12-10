import { expect, test } from "bun:test";
import { mkdir, readFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import type { SessionUpdate } from "@agentclientprotocol/sdk";
import {
	hash,
	indexFile,
	logFile,
	readAcpChildren,
} from "../src/harnesses/acp-child-index.ts";
import { AcpChildReplay } from "../src/harnesses/acp-child-replay.ts";
import { AcpChildren } from "../src/harnesses/acp-children.ts";
import {
	applyVibeChild,
	vibeSpawnId,
} from "../src/harnesses/acp-vibe-children.ts";
import { withSubagentEnv } from "./child-harness.ts";

test("Vibe uses its native child IDs for equal titles, restores public messages once, and rejects unrelated sessions", () =>
	withSubagentEnv(
		"pulsar-vibe-children-",
		(home) => ({ PULSAR_HOME: home }),
		async (home) => {
			const harness = "mistral-vibe",
				root = "root",
				a = `child-${"a".repeat(24)}`,
				b = `child-${"b".repeat(24)}`;
			const spawn = (id: string): SessionUpdate => ({
				sessionUpdate: "tool_call_update",
				toolCallId: `call-${id}`,
				status: "completed",
				title: "Starting Twin",
				_meta: {
					tool_name: "agents.spawn",
					effect_kind: "subagent",
					child_session_id: id,
				},
			});
			const notices = (id: string, status: string): SessionUpdate => ({
				sessionUpdate: "session_info_update",
				_meta: {
					"pulsar.vibe.child": {
						id,
						name: "/root/Twin",
						status,
						messages: [
							{
								id: "shared-message-id",
								role: "assistant",
								text: id,
								at: 1700000000000,
							},
							{
								id: "internal",
								role: "system",
								text: "hidden",
								at: 1700000000001,
							},
						],
					},
				},
			});
			let replay = new AcpChildReplay(join(home, "first.db"));
			try {
				await mkdir(dirname(indexFile(harness, root)), { recursive: true });
				let children = new AcpChildren(harness, root, () => {});
				for (const id of [a, b]) {
					const update = spawn(id);
					expect(vibeSpawnId(update)).toBe(id);
					expect(
						vibeSpawnId({ ...update, status: "failed" } as SessionUpdate),
					).toBeUndefined();
					expect(vibeSpawnId(spawn("../bad"))).toBeUndefined();
					children.update(root, update, () => {});
					expect(
						applyVibeChild(
							root,
							"other",
							notices(id, "running"),
							children,
							replay,
						),
					).toBe(false);
					applyVibeChild(
						root,
						root,
						{
							sessionUpdate: "session_info_update",
							_meta: {
								"pulsar.vibe.child": {
									id,
									name: "/root/Twin",
									status: "running",
								},
							},
						},
						children,
						replay,
					);
					applyVibeChild(root, root, notices(id, "running"), children, replay);
					await children.flush();
					const active = await readFile(
						logFile(harness, root, hash(id)),
						"utf8",
					);
					expect(JSON.parse(active.trim())).toMatchObject({ text: id });
					applyVibeChild(root, root, notices(id, "idle"), children, replay);
				}
				await children.flush();
				const rows = await readAcpChildren(harness, root);
				expect(rows.map((r) => [r.name, r.state, r.callId])).toEqual([
					["Twin", "running", `call-${a}`],
					["Twin", "running", `call-${b}`],
				]);
				replay.close();
				replay = new AcpChildReplay(join(home, "second.db"));
				await replay.index(harness, root, new AbortController().signal);
				children = new AcpChildren(harness, root, () => {}, rows);
				for (const id of [a, b]) {
					children.update(
						root,
						{
							sessionUpdate: "subagent_update",
							sessionId: id,
							state: { state: "idle" },
						},
						() => {},
					);
					applyVibeChild(root, root, notices(id, "idle"), children, replay);
				}
				await children.flush();
				for (const id of [a, b]) {
					const records = (
						await readFile(logFile(harness, root, hash(id)), "utf8")
					)
						.trim()
						.split("\n")
						.map((v) => JSON.parse(v));
					expect(records).toHaveLength(1);
					expect(records[0]).toMatchObject({
						role: "assistant",
						text: id,
						ts: 1700000000000,
					});
				}
			} finally {
				replay.close();
			}
		},
	));
