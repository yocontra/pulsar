import { describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { StaticIdentity } from "../src/http/identity.ts";
import type {
	AgentProfile,
	LaunchParams,
	LaunchState,
	RepoScript,
	SessionOptionsResponse,
	SessionVerifyResponse,
} from "../src/http/wire.ts";
import { AgentControl } from "../src/service/agent-control.ts";
import type { Caller } from "../src/service/caller.ts";
import { PulsarService } from "../src/service/index.ts";
import { Store } from "../src/store.ts";
import { HttpTransport } from "../src/transport/http.ts";
import { registration, until } from "./helpers.ts";
import { SoftAuthenticator } from "./webauthn.ts";

const ORIGIN = "http://127.0.0.1:7337";
const RP = { rpId: "127.0.0.1", origins: [ORIGIN] };
const OWNER = "me@example.com";

function setupService() {
	const store = new Store(":memory:");
	const launched: Array<{ machine: string | null; params: LaunchParams }> = [];
	const service = new PulsarService({
		store,
		scan: false,
		machine: "studio",
		approvals: { timeoutMs: 10_000 },
	});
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

	const connect = (name: string, cwd = "/tmp") => {
		const ac = new AbortController();
		const caller: Caller = {
			principal: { kind: "terminal" },
			closed: ac.signal,
			emit: () => {},
		};
		service.attach(caller);
		service.setRole(caller, "extension");
		const agent = service.registerAgent(
			caller,
			registration({ sessionId: `s_${name}`, name, cwd }),
		);
		return { caller, agent, close: () => ac.abort() };
	};

	const enrollPasskey = async () => {
		const auth = new SoftAuthenticator({ origin: ORIGIN, rpId: RP.rpId });
		const reg = await service.approvals.passkeys.registrationOptions(
			OWNER,
			RP,
			{
				label: "Passkey",
			},
		);
		await service.approvals.passkeys.verifyRegistration(
			OWNER,
			RP,
			auth.register(reg),
		);
		return auth;
	};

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
		done: () => {
			service.stop();
			store.close();
		},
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

	test("HTTP API handles profiles, scripts, fork, archive, and session-gated control policy", async () => {
		const dir = mkdtempSync(join(tmpdir(), "pulsar-http-m1-"));
		writeFileSync(join(dir, ".env"), "LOCAL_KEY=1\n");
		writeFileSync(join(dir, "bun.lock"), "");
		writeFileSync(
			join(dir, "package.json"),
			JSON.stringify({ name: "demo", scripts: { test: "echo passed" } }),
		);
		const store = new Store(":memory:");
		const service = new PulsarService({
			store,
			scan: false,
			machine: "studio",
		});
		const transport = new HttpTransport(service, {
			identity: new StaticIdentity(OWNER, "mac"),
			owner: OWNER,
			hosts: ["127.0.0.1"],
			port: 0,
			webRoot: null,
		});
		await transport.listen();
		const ac = new AbortController();
		const caller: Caller = {
			principal: { kind: "terminal" },
			closed: ac.signal,
			emit: () => {},
		};
		service.attach(caller);
		service.setRole(caller, "extension");
		const worker = service.registerAgent(
			caller,
			registration({ sessionId: "http-w", name: "http-worker", cwd: dir }),
		);
		try {
			const base = `http://127.0.0.1:${transport.port}`;
			const req = (path: string, init: RequestInit = {}) =>
				fetch(`${base}/api/v1${path}`, {
					...init,
					headers: {
						"X-Pulsar": "1",
						Origin: base,
						...(init.body ? { "Content-Type": "application/json" } : {}),
						...init.headers,
					},
				});

			const envRes = await (
				await req(`/launch/env-files?cwd=${encodeURIComponent(dir)}`)
			).json();
			expect(envRes).toEqual({ envFiles: [".env"] });

			const created = (await (
				await req("/profiles", {
					method: "POST",
					body: JSON.stringify({
						name: "Reviewer",
						harness: "codex",
						worktree: true,
					}),
				})
			).json()) as { profile: AgentProfile };
			expect(created.profile.name).toBe("Reviewer");

			const listRes = (await (await req("/profiles")).json()) as {
				items: AgentProfile[];
			};
			expect(listRes.items).toHaveLength(1);

			const scriptsRes = (await (
				await req(`/agents/${encodeURIComponent(worker.id)}/scripts`)
			).json()) as { scripts: RepoScript[] };
			expect(scriptsRes.scripts[0]).toMatchObject({
				id: "pkg:test",
				runner: "bun",
			});

			// Control policy PUT requires Prove Human session.
			const unverifiedPut = await req("/settings/control-policy", {
				method: "PUT",
				body: JSON.stringify({ policy: "auto-owned" }),
			});
			expect(unverifiedPut.status).toBe(401);

			const auth = new SoftAuthenticator({
				origin: base,
				rpId: "localhost",
			});
			const regRes = await req("/passkeys/register/options", {
				method: "POST",
				body: JSON.stringify({ label: "Browser" }),
			});
			expect(regRes.status).toBe(200);
			const reg = (await regRes.json()) as { options: unknown };
			const verifyRegRes = await req("/passkeys/register/verify", {
				method: "POST",
				body: JSON.stringify({
					response: auth.register(reg.options as never),
				}),
			});
			expect(verifyRegRes.status).toBe(200);
			const optsRes = await req("/session/options", {
				method: "POST",
				body: JSON.stringify({ device: "Browser" }),
			});
			expect(optsRes.status).toBe(200);
			const opts = (await optsRes.json()) as SessionOptionsResponse;
			const verifyRes = await req("/session/verify", {
				method: "POST",
				body: JSON.stringify({
					requestId: opts.requestId,
					assertion: auth.assert(opts.options as never),
				}),
			});
			expect(verifyRes.status).toBe(200);
			const session = (await verifyRes.json()) as SessionVerifyResponse;

			const verifiedPut = await req("/settings/control-policy", {
				method: "PUT",
				headers: { Authorization: `Bearer ${session.token}` },
				body: JSON.stringify({ policy: "auto-owned" }),
			});
			expect(verifiedPut.status).toBe(200);
			expect(await verifiedPut.json()).toEqual({ policy: "auto-owned" });

			const arch = await req(
				`/agents/${encodeURIComponent(worker.id)}/archive`,
				{
					method: "POST",
					headers: { Authorization: `Bearer ${session.token}` },
					body: "{}",
				},
			);
			expect(arch.status).toBe(200);
			expect(store.isArchived(worker.id)).toBe(true);

			const unarch = await req(
				`/agents/${encodeURIComponent(worker.id)}/unarchive`,
				{
					method: "POST",
					headers: { Authorization: `Bearer ${session.token}` },
					body: "{}",
				},
			);
			expect(unarch.status).toBe(200);
			expect(store.isArchived(worker.id)).toBe(false);

			// Delete profile
			const del = await req(
				`/profiles/${encodeURIComponent(created.profile.id)}`,
				{
					method: "DELETE",
				},
			);
			expect(del.status).toBe(200);
		} finally {
			ac.abort();
			await transport.close();
			service.stop();
			store.close();
			rmSync(dir, { recursive: true, force: true });
		}
	});
});
