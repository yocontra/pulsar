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
	const convertible = new Set<string>();
	const control = new AgentControl({
		store,
		registry: service.registry,
		approvals: service.approvals,
		inspector: service.inspector,
		controls: service.controls,
		events: service.events,
		sessionHistory: () => (service as unknown as { history: never }).history,
		checkpoints: service.checkpoints,
		conversation: async (_as, id) => {
			if (!convertible.has(id)) throw new Error("none");
			return { harness: "claude", file: "/s.jsonl", name: "source" };
		},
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
	const decide = async (
		auth: SoftAuthenticator,
		agentId: string,
		decision: "allow-once" | "deny",
		note?: string,
	) => {
		await until(() => service.approvals.pendingFor(agentId).length > 0);
		const card = service.approvals.pendingFor(agentId)[0]!;
		const human = { kind: "human" as const, login: OWNER, node: "phone" };
		const opts = await service.approvals.options(
			human,
			RP,
			card.requestId,
			decision,
			{ note: note ?? null },
		);
		if ("register" in opts) throw new Error("unexpected registration");
		await service.approvals.decide(human, RP, card.requestId, {
			decision,
			note,
			assertion: auth.assert(opts.options as { challenge: string }),
		});
	};
	return {
		store,
		control,
		launched,
		convertible,
		decide,
		done: rig.close,
		connect: (name: string, cwd = "/tmp") =>
			attachExtension({ sessionId: `s_${name}`, name, cwd }),
		enroll: () =>
			rig.enrollPasskey({
				origin: ORIGIN,
				rpId: RP.rpId,
				label: "Passkey",
				owner: OWNER,
			}),
	};
}

describe("AgentControl & manage_agent", () => {
	test("confirm, auto-owned & deny policies enforce lineage and targets", async () => {
		const t = setupService();
		try {
			const auth = await t.enroll();
			const lead = t.connect("lead", "/tmp/work");

			expect(t.store.getAgentControlPolicy()).toBe("auto-owned");
			t.store.setAgentControlPolicy("confirm");
			const pendingAllow = t.control.execute(lead.caller, {
				action: "spawn",
				cwd: "/tmp/work",
				harness: "claude",
				worktree: true,
				prompt: "Build tests",
			});
			await t.decide(auth, lead.agent.id, "allow-once");
			expect(await pendingAllow).toMatchObject({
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
			await t.decide(auth, lead.agent.id, "deny", "not now");
			await expect(pendingDeny).rejects.toMatchObject({
				code: "forbidden",
				message: expect.stringContaining("not now"),
			});

			t.store.setAgentControlPolicy("auto-owned");
			const [parent, child] = [t.connect("parent"), t.connect("child")];
			t.store.setLineage(child.agent.id, parent.agent.id, "spawn");
			expect(
				await t.control.execute(parent.caller, {
					action: "spawn",
					cwd: "/tmp/repo",
					harness: "claude",
				}),
			).toMatchObject({ ok: true, approvedBy: "policy" });
			expect(
				await t.control.execute(parent.caller, {
					action: "archive",
					target: `agent:${child.agent.name}`,
				}),
			).toMatchObject({ ok: true, approvedBy: "policy" });
			expect(t.store.isArchived(child.agent.id)).toBe(true);

			await expect(
				t.control.execute(parent.caller, {
					action: "archive",
					target: "parent",
				}),
			).rejects.toMatchObject({ code: "bad_request" });
			t.store.setAgentControlPolicy("deny");
			await expect(
				t.control.execute(parent.caller, { action: "spawn", cwd: "/tmp" }),
			).rejects.toMatchObject({ code: "forbidden" });
		} finally {
			t.done();
		}
	});

	test("a handoff carries the conversation when it can, else a brief", async () => {
		const t = setupService();
		try {
			t.store.setAgentControlPolicy("auto-owned");
			const [lead, child] = [t.connect("lead"), t.connect("child")];
			t.store.setLineage(child.agent.id, lead.agent.id, "spawn");
			const handoff = async (harness: string, prompt?: string) => {
				await t.control.execute(lead.caller, {
					action: "handoff",
					target: `agent:${child.agent.name}`,
					harness: harness as "codex",
					...(prompt && { prompt }),
				});
				return t.launched.at(-1)!.params;
			};
			const brief = await handoff("codex");
			expect(brief.convert).toBeUndefined();
			t.convertible.add(child.agent.id);
			const full = await handoff("codex");
			expect(full).toMatchObject({
				convert: true,
				parentAgentId: child.agent.id,
				lineageKind: "handoff",
			});
			expect(full.prompt).toContain("Continue its work.");
			expect(full.prompt!.length).toBeLessThan(brief.prompt!.length);
			expect((await handoff("codex", "Fix it")).prompt).toContain("Fix it");
			expect((await handoff("opencode")).convert).toBeUndefined();
		} finally {
			t.done();
		}
	});

	test("HTTP API handles profiles, scripts, archive & control policy", () =>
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
				expect(
					(await rig.json(`/launch/env-files?cwd=${encodeURIComponent(dir)}`))
						.body,
				).toEqual({ envFiles: [".env"] });
				const created = await rig.post<{ profile: AgentProfile }>("/profiles", {
					name: "Reviewer",
					harness: "codex",
					worktree: true,
				});
				expect(created.body.profile.name).toBe("Reviewer");
				expect(
					(
						await rig.json<{ scripts: RepoScript[] }>(
							`/agents/${encodeURIComponent(worker.id)}/scripts`,
						)
					).body.scripts[0],
				).toMatchObject({ id: "pkg:test", runner: "bun" });
				expect(
					(
						await rig.api("/settings/control-policy", {
							method: "PUT",
							body: JSON.stringify({ policy: "auto-owned" }),
						})
					).status,
				).toBe(401);
				const { token } = await rig.startSession({ label: "Browser" });
				expect(
					(
						await rig.json("/settings/control-policy", {
							method: "PUT",
							headers: { Authorization: `Bearer ${token}` },
							body: JSON.stringify({ policy: "auto-owned" }),
						})
					).status,
				).toBe(200);
				expect(
					(
						await rig.postAs(
							`/agents/${encodeURIComponent(worker.id)}/archive`,
							{},
							token,
						)
					).status,
				).toBe(200);
				expect(rig.store.isArchived(worker.id)).toBe(true);
				expect(
					(
						await rig.postAs(
							`/agents/${encodeURIComponent(worker.id)}/unarchive`,
							{},
							token,
						)
					).status,
				).toBe(200);
				expect(
					(
						await rig.api(
							`/profiles/${encodeURIComponent(created.body.profile.id)}`,
							{ method: "DELETE" },
						)
					).status,
				).toBe(200);
			} finally {
				await rig.close();
			}
		}));
});
