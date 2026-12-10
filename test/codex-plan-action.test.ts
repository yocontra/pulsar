import { expect, test } from "bun:test";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { AgentModes, ControlResult } from "../src/http/wire.ts";
import { withEnv, withTempDir } from "./helpers.ts";
import { createHttpRig } from "./http-harness.ts";

test("the Codex action requires human proof, checks freshness and starts at most one verified turn", () =>
	withTempDir("pulsar-plan-action-", (home) =>
		withEnv({ CODEX_HOME: home }, async () => {
			const threadId = "01a2340a-1234-7000-8000-000000000001";
			const path = join(home, "sessions", "2026", "12", "01");
			mkdirSync(path, { recursive: true });
			const rollout = join(path, `rollout-test-${threadId}.jsonl`);
			const plan = "# Local test plan\n\nWrite a local test.";
			const event = (payload: unknown) =>
				JSON.stringify({ type: "event_msg", payload });
			const writePlan = (text: string) =>
				writeFileSync(
					rollout,
					[
						event({
							type: "task_started",
							turn_id: "planning",
							collaboration_mode_kind: "plan",
						}),
						event({
							type: "item_completed",
							turn_id: "planning",
							item: { type: "Plan", id: "plan", text },
						}),
						event({ type: "task_complete", turn_id: "planning" }),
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
							async codex(calls) {
								return calls.map(([method, unknownParams]) => {
									const params = unknownParams as Record<string, unknown>;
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
									if (method === "thread/turns/list") {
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
									}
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
								});
							},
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
				const view = await modes();
				expect(view).toMatchObject({ text: plan });
				const planId = view!.id;
				expect((await rig.post(actPath, { planId })).status).toBe(401);
				expect(starts).toHaveLength(0);

				const { token } = await rig.startSession({ label: "Fixture" });
				const submit = async (id: string) => {
					const response = await rig.postAs<ControlResult>(
						actPath,
						{ planId: id },
						token,
					);
					expect(response.status).toBe(200);
					return response.body.result;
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
				const outcomes = await Promise.all([submit(latest), submit(latest)]);
				expect(outcomes.toSorted()).toEqual(["blocked", "ok"]);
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
