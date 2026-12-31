import { expect, test } from "bun:test";
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import type { Tool } from "../src/mcp-server.ts";
import {
	type PulsarToolSession,
	registerPulsarTools,
} from "../src/mcp-tools.ts";
import { withTempDir } from "./helpers.ts";
import { createHttpRig } from "./http-harness.ts";

test("rollingSummary, inspector view=checkpoints, HTTP /fleet & MCP list_agents views", () =>
	withTempDir("pulsar-fleet-", async (workspace) => {
		writeFileSync(join(workspace, "app.ts"), "export const x = 1;\n");
		const rig = await createHttpRig({
			node: "mac",
			service: { transcripts: { resolve: () => null } },
		});
		try {
			const { store, service, http } = rig;
			const connect = async (
				name: string,
				status: "busy" | "idle",
				project: string,
			) => {
				const attached = rig.attachExtension({
					sessionId: `s_${name}`,
					name,
					cwd: workspace,
					project,
					harness: "codex",
				});
				await service.handle(attached.caller, "set_status", { status });
				return attached;
			};
			const a1 = await connect("codex@fleet-a", "busy", "pulsar");
			const a2 = await connect("codex@fleet-b", "idle", "billing");
			store.setAgentSummary(
				a1.agent.id,
				"Implementing lock-free checkpoints",
				"t_1",
			);
			store.saveCheckpoint({
				id: "cp_test01",
				agentId: a1.agent.id,
				agentName: a1.agent.name,
				cwd: workspace,
				repoRoot: workspace,
				label: "after tests",
				ref: "refs/pulsar/checkpoints/test/cp_test01",
				commitSha: "abcdef1234567890",
				treeSha: "1234567890abcdef",
				filesChanged: 3,
				createdAt: Date.now(),
			});
			store.recordCommitAttribution({
				sha: "deadbeef1234567890abcdef1234567890abcdef",
				repoRoot: workspace,
				agentId: a1.agent.id,
				agentName: a1.agent.name,
				harness: "codex",
				machine: "studio",
				branch: "main",
				summary: "Wire checkpoints into service",
				recordedAt: Date.now(),
			});

			expect(service.publicAgent(a1.agent).rollingSummary).toBe(
				"Implementing lock-free checkpoints",
			);
			const inspected = await service.inspector.inspect(
				{ kind: "human", login: "me@example.com", node: "laptop" },
				a1.agent.id,
				{ view: "checkpoints" },
			);
			for (const needle of ["cp_test01", "after tests", "deadbeef"])
				expect(inspected.text).toContain(needle);

			const fleetRes = await fetch(
				`http://127.0.0.1:${http.port}/api/v1/fleet`,
				{
					headers: {
						Origin: `http://127.0.0.1:${http.port}`,
						"X-Pulsar": "1",
					},
				},
			);
			expect(fleetRes.status).toBe(200);
			const fleet = (await fleetRes.json()) as {
				agents: Array<{ id: string; rollingSummary?: string }>;
				machines: Array<{
					name: string;
					totalAgents: number;
					busyAgents: number;
				}>;
				overlaps: unknown[];
				limits: unknown;
			};
			expect(
				fleet.agents.find((x) => x.id === a1.agent.id)?.rollingSummary,
			).toBe("Implementing lock-free checkpoints");
			expect(fleet.machines[0]).toMatchObject({
				name: "studio",
				totalAgents: 2,
				busyAgents: 1,
			});
			expect(Array.isArray(fleet.overlaps)).toBe(true);
			expect(fleet.limits).toMatchObject({
				limits: expect.any(Array),
				settings: { enabled: true, thresholds: [80, 95] },
			});

			const tools = new Map<string, Tool>();
			const session: PulsarToolSession = {
				me: service.publicAgent(a2.agent),
				unread: 0,
				unreadAt: Date.now(),
				call: <T>(method: string, params?: unknown) =>
					service.handle(
						a2.caller,
						method,
						(params ?? {}) as Record<string, unknown>,
					) as Promise<T>,
			};
			registerPulsarTools(
				(t) => tools.set(t.name, t),
				async () => session,
			);
			expect(tools.size).toBe(12);
			const listTool = tools.get("list_agents")!;
			const textOf = async (args: Record<string, unknown>) =>
				(
					(await listTool.handler(args as never, undefined)).content[0] as {
						text: string;
					}
				).text;
			const fleetText = await textOf({ view: "fleet" });
			for (const s of [
				"Machines (1):",
				"studio",
				"Implementing lock-free checkpoints",
			])
				expect(fleetText).toContain(s);
			expect(await textOf({ view: "limits" })).toContain("Harness limits:");
			expect(await textOf({ selector: "select:*" })).toContain(
				"Implementing lock-free checkpoints",
			);
		} finally {
			await rig.close();
		}
	}));
