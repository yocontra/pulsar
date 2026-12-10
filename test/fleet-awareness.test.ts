import { afterEach, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { StaticIdentity } from "../src/http/identity.ts";
import type { Tool } from "../src/mcp-server.ts";
import {
	type PulsarToolSession,
	registerPulsarTools,
} from "../src/mcp-tools.ts";
import type { Caller } from "../src/service/caller.ts";
import { PulsarService } from "../src/service/index.ts";
import { Store } from "../src/store.ts";
import { HttpTransport } from "../src/transport/http.ts";
import { registration } from "./helpers.ts";

describe("Rolling summaries, Inspector checkpoints view & Fleet awareness", () => {
	const cleanups: Array<() => void> = [];
	const dirs: string[] = [];

	afterEach(() => {
		for (const fn of cleanups.splice(0)) fn();
		for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
	});

	test("exposes rollingSummary, inspect view=checkpoints, HTTP /fleet, and MCP list_agents view=fleet|overlaps|limits", async () => {
		const workspace = mkdtempSync(join(tmpdir(), "pulsar-fleet-"));
		dirs.push(workspace);
		writeFileSync(join(workspace, "app.ts"), "export const x = 1;\n");

		const store = new Store(":memory:");
		const service = new PulsarService({
			store,
			scan: false,
			machine: "studio",
			transcripts: {
				resolve: () => null,
			},
		});
		const http = new HttpTransport(service, {
			identity: new StaticIdentity("me@example.com", "mac"),
			owner: "me@example.com",
			hosts: ["127.0.0.1"],
			port: 0,
			webRoot: null,
		});
		await http.listen();
		cleanups.push(() => {
			void http.close();
			service.stop();
			store.close();
		});

		const connect = async (
			name: string,
			status: "busy" | "idle",
			project: string,
		) => {
			const caller: Caller = {
				principal: { kind: "terminal" },
				closed: new AbortController().signal,
				emit: () => {},
			};
			service.attach(caller);
			service.setRole(caller, "extension");
			const agent = service.registerAgent(
				caller,
				registration({
					sessionId: `s_${name}`,
					name,
					cwd: workspace,
					project,
					harness: "codex",
				}),
			);
			await service.handle(caller, "set_status", { status });
			return { caller, agent };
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

		// rollingSummary appears on PublicAgent view
		expect(service.publicAgent(a1.agent).rollingSummary).toBe(
			"Implementing lock-free checkpoints",
		);

		// inspect_agent view=checkpoints includes saved checkpoint + attributed commit
		const inspected = await service.inspector.inspect(
			{ kind: "human", login: "me@example.com", node: "laptop" },
			a1.agent.id,
			{ view: "checkpoints" },
		);
		expect(inspected.text).toContain("cp_test01");
		expect(inspected.text).toContain("after tests");
		expect(inspected.text).toContain("deadbeef");

		// HTTP GET /fleet
		const fleetRes = await fetch(`http://127.0.0.1:${http.port}/api/v1/fleet`, {
			headers: {
				Origin: `http://127.0.0.1:${http.port}`,
				"X-Pulsar": "1",
			},
		});
		expect(fleetRes.status).toBe(200);
		const fleetJson = (await fleetRes.json()) as {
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
			fleetJson.agents.find((x) => x.id === a1.agent.id)?.rollingSummary,
		).toBe("Implementing lock-free checkpoints");
		expect(fleetJson.machines[0]).toMatchObject({
			name: "studio",
			totalAgents: 2,
			busyAgents: 1,
		});
		expect(Array.isArray(fleetJson.overlaps)).toBe(true);
		expect(fleetJson.limits).toBeTruthy();

		// MCP tools: list_agents view=fleet | overlaps | limits + default agents view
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

		expect(tools.size).toBe(10);
		const listTool = tools.get("list_agents")!;
		const callTool = (args: Record<string, unknown>) =>
			listTool.handler(args as never, undefined);
		const fleetMcp = await callTool({ view: "fleet" });
		const fleetText = (fleetMcp.content[0] as { text: string }).text;
		expect(fleetText).toContain("Machines (1):");
		expect(fleetText).toContain("studio");
		expect(fleetText).toContain("Implementing lock-free checkpoints");

		const limitsMcp = await callTool({ view: "limits" });
		expect((limitsMcp.content[0] as { text: string }).text).toContain(
			"Harness limits:",
		);

		const agentsMcp = await callTool({ selector: "select:*" });
		expect((agentsMcp.content[0] as { text: string }).text).toContain(
			"Implementing lock-free checkpoints",
		);
	});
});
