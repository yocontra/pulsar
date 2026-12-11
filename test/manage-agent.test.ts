import { describe, expect, test } from "bun:test";
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import type {
	AgentProfile,
	LaunchParams,
	LaunchState,
	RepoScript,
} from "../src/http/wire.ts";
import { AgentControl } from "../src/service/agent-control.ts";
import { until, withTempDir } from "./helpers.ts";
import { createHttpRig, createServiceRig } from "./http-harness.ts";
import type { SoftAuthenticator } from "./webauthn.ts";

const ORIGIN = "http://127.0.0.1:7337";
const RP = { rpId: "127.0.0.1", origins: [ORIGIN] };
const OWNER = "me@example.com";

function setupService() {
	const rig = createServiceRig({
		service: { approvals: { timeoutMs: 10_000 } },
	});
	const { store, service, attachExtension } = rig;
	const launched: Array<{ machine: string | null; params: LaunchParams }> = [];
	const control = new AgentControl({
		store,
		registry: service.registry,
		approvals: service.approvals,
		inspector: service.inspector,
		controls: service.controls,
		events: service.events,
		sessionHistory: () => (service as unknown as { history: never }).history,
		checkpoints: service.checkpoints,
		machineName: () => "studio",
		launchStart: async (_user, machine, params) => {
			launched.push({ machine, params });
			return {
				id: `l_test_${launched.length}`,
				machineId: service.machineId,
				machine: machine ?? "studio",
				harness: params.harness,
				cwd: params.cwd,
				branch: params.branch ?? null,
				step: "done",
				detail: null,
				error: null,
				agentId: null,
				session: null,
				prompt: Boolean(params.prompt),
				sent: Boolean(params.prompt),
				startedAt: Date.now(),
				updatedAt: Date.now(),
			} satisfies LaunchState;
		},
		stopAgent: (principal, id) => service.stopAgent(principal, id),
	});

	const connect = (name: string, cwd = "/tmp") =>
		attachExtension({ sessionId: `s_${name}`, name, cwd });

	const enrollPasskey = () =>
		rig.enrollPasskey({
			origin: ORIGIN,
			rpId: RP.rpId,
			label: "Passkey",
			owner: OWNER,
		});

	const decidePending = async (
		auth: SoftAuthenticator,
		agentId: string,
		decision: "allow-once" | "deny",
		note?: string,
	) => {
		await until(() => service.approvals.pendingFor(agentId).length > 0);
		const card = service.approvals.pendingFor(agentId)[0]!;
		expect(card.tool).toBe("pulsar.manage_agent");
		const opts = await service.approvals.options(
			{ kind: "human", login: OWNER, node: "phone" },
			RP,
			card.requestId,
			decision,
			{ note: note ?? null },
		);
		if ("register" in opts) throw new Error("unexpected passkey registration");
		await service.approvals.decide(
			{ kind: "human", login: OWNER, node: "phone" },
			RP,
			card.requestId,
			{
				decision,
				note,
				assertion: auth.assert(opts.options as { challenge: string }),
			},
		);
	};

	return {
		store,
		service,
		control,
		launched,
		connect,
		enrollPasskey,
		decidePending,
		done: rig.close,
	};
}

describe("AgentControl & manage_agent", () => {
	test("confirm policy escalates to Needs You and honors allow/deny via Prove Human", async () => {
		const t = setupService();
		try {
			const auth = await t.enrollPasskey();
			const lead = t.connect("lead", "/tmp/work");

			const pendingAllow = t.control.execute(lead.caller, {
				action: "spawn",
				cwd: "/tmp/work",
				harness: "claude",
				worktree: true,
				prompt: "Build tests",
			});
			await t.decidePending(auth, lead.agent.id, "allow-once");
			const ok = await pendingAllow;
			expect(ok).toMatchObject({
				ok: true,
				action: "spawn",
				approvedBy: "confirm",
				launchId: "l_test_1",
			});
			expect(t.launched[0]!.params).toMatchObject({
				workspace: "worktree",
				parentAgentId: lead.agent.id,
				lineageKind: "spawn",
				prompt: "Build tests",
			});

			const pendingDeny = t.control.execute(lead.caller, {
				action: "spawn",
				cwd: "/tmp/work",
				harness: "codex",
			});
			await t.decidePending(auth, lead.agent.id, "deny", "not now");
			await expect(pendingDeny).rejects.toMatchObject({
				code: "forbidden",
				message: expect.stringContaining("not now"),
			});
		} finally {
			t.done();
		}
	});

	test("auto-owned allows spawn and descendant control without confirm, escalates unrelated agents", async () => {
		const t = setupService();
		try {
			const auth = await t.enrollPasskey();
			t.store.setAgentControlPolicy("auto-owned");
			const parent = t.connect("parent");
			const child = t.connect("child");
			const stranger = t.connect("stranger");
			t.store.setLineage(child.agent.id, parent.agent.id, "spawn");

			const spawned = await t.control.execute(parent.caller, {
				action: "spawn",
				cwd: "/tmp/repo",
				harness: "claude",
			});
			expect(spawned).toMatchObject({ ok: true, approvedBy: "policy" });

			const archived = await t.control.execute(parent.caller, {
				action: "archive",
				target: `agent:${child.agent.name}`,
			});
			expect(archived).toMatchObject({
				ok: true,
				action: "archive",
				approvedBy: "policy",
			});
			expect(t.store.isArchived(child.agent.id)).toBe(true);

			const unarchived = await t.control.execute(parent.caller, {
				action: "unarchive",
				target: `agent:${child.agent.id}`,
			});
			expect(unarchived).toMatchObject({ ok: true, approvedBy: "policy" });
			expect(t.store.isArchived(child.agent.id)).toBe(false);

			const unowned = t.control.execute(parent.caller, {
				action: "archive",
				target: `agent:${stranger.agent.name}`,
			});
			await t.decidePending(auth, parent.agent.id, "allow-once");
			expect(await unowned).toMatchObject({
				ok: true,
				approvedBy: "confirm",
			});
		} finally {
			t.done();
		}
	});

	test("deny policy blocks agent calls and strict canonical target is required", async () => {
		const t = setupService();
		try {
			const agent = t.connect("worker");
			await expect(
				t.control.execute(agent.caller, {
					action: "archive",
					target: "worker",
				}),
			).rejects.toMatchObject({ code: "bad_request" });

			t.store.setAgentControlPolicy("deny");
			await expect(
				t.control.execute(agent.caller, {
					action: "spawn",
					cwd: "/tmp",
				}),
			).rejects.toMatchObject({ code: "forbidden" });
		} finally {
			t.done();
		}
	});

	test("HTTP API handles profiles, scripts, fork, archive, and session-gated control policy", () =>
		withTempDir("pulsar-http-m1-", async (dir) => {
			writeFileSync(join(dir, ".env"), "LOCAL_KEY=1\n");
			writeFileSync(join(dir, "bun.lock"), "");
			writeFileSync(
				join(dir, "package.json"),
				JSON.stringify({ name: "demo", scripts: { test: "echo passed" } }),
			);
			const rig = await createHttpRig({ owner: OWNER });
			const { agent: worker } = rig.attachExtension({
				sessionId: "http-w",
				name: "http-worker",
				cwd: dir,
			});
			try {
				const envRes = await rig.json(
					`/launch/env-files?cwd=${encodeURIComponent(dir)}`,
				);
				expect(envRes.body).toEqual({ envFiles: [".env"] });

				const created = await rig.post<{ profile: AgentProfile }>("/profiles", {
					name: "Reviewer",
					harness: "codex",
					worktree: true,
				});
				expect(created.body.profile.name).toBe("Reviewer");

				const listRes = await rig.json<{ items: AgentProfile[] }>("/profiles");
				expect(listRes.body.items).toHaveLength(1);

				const scriptsRes = await rig.json<{ scripts: RepoScript[] }>(
					`/agents/${encodeURIComponent(worker.id)}/scripts`,
				);
				expect(scriptsRes.body.scripts[0]).toMatchObject({
					id: "pkg:test",
					runner: "bun",
				});

				// Control policy PUT requires Prove Human session.
				const unverifiedPut = await rig.api("/settings/control-policy", {
					method: "PUT",
					body: JSON.stringify({ policy: "auto-owned" }),
				});
				expect(unverifiedPut.status).toBe(401);

				const { token } = await rig.startSession({ label: "Browser" });
				const verifiedPut = await rig.json("/settings/control-policy", {
					method: "PUT",
					headers: { Authorization: `Bearer ${token}` },
					body: JSON.stringify({ policy: "auto-owned" }),
				});
				expect(verifiedPut.status).toBe(200);
				expect(verifiedPut.body).toEqual({ policy: "auto-owned" });

				const arch = await rig.postAs(
					`/agents/${encodeURIComponent(worker.id)}/archive`,
					{},
					token,
				);
				expect(arch.status).toBe(200);
				expect(rig.store.isArchived(worker.id)).toBe(true);

				const unarch = await rig.postAs(
					`/agents/${encodeURIComponent(worker.id)}/unarchive`,
					{},
					token,
				);
				expect(unarch.status).toBe(200);
				expect(rig.store.isArchived(worker.id)).toBe(false);

				const del = await rig.api(
					`/profiles/${encodeURIComponent(created.body.profile.id)}`,
					{ method: "DELETE" },
				);
				expect(del.status).toBe(200);
			} finally {
				await rig.close();
			}
		}));
});
