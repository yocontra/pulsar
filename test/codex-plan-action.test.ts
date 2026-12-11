import { expect, test } from "bun:test";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { AgentModes, ControlResult } from "../src/http/wire.ts";
import { withEnv, withTempDir } from "./helpers.ts";
import { createHttpRig } from "./http-harness.ts";

test("Codex plan action requires human proof, checks freshness and starts at most one verified turn", () =>
	withTempDir("pulsar-plan-action-", (home) =>
		withEnv({ CODEX_HOME: home }, async () => {
			const threadId = "01a2340a-1234-7000-8000-000000000001";
			const dir = join(home, "sessions/2026/12/01");
			mkdirSync(dir, { recursive: true });
			const rollout = join(dir, `rollout-test-${threadId}.jsonl`);
			const plan = "# Local test plan\n\nWrite a local test.";
			const ev = (payload: unknown) =>
				JSON.stringify({ type: "event_msg", payload });
			const writePlan = (text: string) =>
				writeFileSync(
					rollout,
					[
						ev({
							type: "task_started",
							turn_id: "planning",
							collaboration_mode_kind: "plan",
						}),
						ev({
							type: "item_completed",
							turn_id: "planning",
							item: { type: "Plan", id: "plan", text },
						}),
						ev({ type: "task_complete", turn_id: "planning" }),
					].join("\n"),
				);
			writePlan(plan);
			let state = "idle";
			let receipt = false;
			let firstClientId: string | undefined;
			const starts: Record<string, unknown>[] = [];
			const rig = await createHttpRig({
				db: join(home, "pulsar.db"),
				machine: "fixture",
				owner: "owner@example.com",
				node: "phone",
				service: {
					controls: {
						ports: {
							pane: async () => null,
							codexReady: async () => true,
							codex: async (calls) =>
								calls.map(([method, raw]) => {
									const params = raw as Record<string, unknown>;
									expect(params.threadId).toBe(threadId);
									if (method === "thread/read")
										return {
											thread: {
												id: threadId,
												status: { type: state },
												model: "fixture-model",
												reasoningEffort: "high",
												canAcceptDirectInput: true,
											},
										};
									if (method === "thread/turns/list")
										return params.itemsView === "full"
											? {
													data: [
														{
															id: "implementation",
															items: [
																{
																	type: "userMessage",
																	clientId: firstClientId,
																},
															],
														},
													],
												}
											: { data: [{ id: "planning", status: "completed" }] };
									if (method === "turn/start") {
										starts.push(params);
										firstClientId = receipt
											? String(params.clientUserMessageId)
											: "other-client";
										return {
											turn: { id: "implementation", status: "inProgress" },
										};
									}
									throw new Error(`Unexpected RPC ${method}`);
								}),
						},
					},
				},
			});
			try {
				const agent = rig.seedAgent({
					harness: "codex",
					sessionId: threadId,
					registered: true,
					status: "idle",
				});
				const agentPath = `/agents/${encodeURIComponent(agent.id)}`;
				const actPath = `${agentPath}/controls/plan`;
				const modes = async () =>
					(await rig.json<AgentModes>(`${agentPath}/modes`)).body.codexPlan;
				const planId = (await modes())!.id;
				expect(
					(await rig.json<AgentModes>(`${agentPath}/modes`)).body.codexPlan,
				).toMatchObject({
					text: plan,
				});
				expect((await rig.post(actPath, { planId })).status).toBe(401);
				expect(starts).toHaveLength(0);

				const { token } = await rig.startSession({ label: "Fixture" });
				const submit = async (id: string) => {
					const r = await rig.postAs<ControlResult>(
						actPath,
						{ planId: id },
						token,
					);
					expect(r.status).toBe(200);
					return r.body.result;
				};

				state = "active";
				expect(await modes()).toBeUndefined();
				expect(await submit(planId)).toBe("blocked");
				state = "idle";

				writePlan(`${plan}\nThen record its results.`);
				expect(await submit(planId)).toBe("blocked");
				expect(starts).toHaveLength(0);
				const revised = (await modes())!.id;
				expect(await submit(revised)).toBe("failed");
				expect(await submit(revised)).toBe("blocked");
				expect(starts).toHaveLength(1);

				receipt = true;
				writePlan(`${plan}\nThen clean up the output.`);
				const latest = (await modes())!.id;
				expect(
					(await Promise.all([submit(latest), submit(latest)])).toSorted(),
				).toEqual(["blocked", "ok"]);
				expect(starts).toHaveLength(2);
				expect(starts.at(-1)).toMatchObject({
					threadId,
					collaborationMode: {
						mode: "default",
						settings: {
							model: "fixture-model",
							reasoning_effort: "high",
							developer_instructions: null,
						},
					},
				});
				expect(await modes()).toBeUndefined();
			} finally {
				await rig.close();
			}
		}),
	));
