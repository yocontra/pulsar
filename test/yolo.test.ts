import { afterEach, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { StaticIdentity } from "../src/http/identity.ts";
import type {
	AgentModes,
	Approval,
	SessionOptionsResponse,
	SessionVerifyResponse,
	YoloResult,
} from "../src/http/wire.ts";
import type { Caller, Principal } from "../src/service/caller.ts";
import { PulsarService } from "../src/service/index.ts";
import { Store } from "../src/store.ts";
import { HttpTransport } from "../src/transport/http.ts";
import { agentClient, operator, registration, startDaemon } from "./helpers.ts";
import { SoftAuthenticator } from "./webauthn.ts";

const OWNER = "me@example.com";
const ORIGIN = "http://localhost:4100";
const rp = { rpId: "localhost", origins: [ORIGIN] };
const user: Principal = {
	kind: "human",
	login: OWNER,
	node: "phone",
	os: "iOS",
	verified: true,
};

const cleanups: (() => void | Promise<void>)[] = [];
afterEach(async () => {
	for (const c of cleanups.splice(0).reverse()) await c();
});

function setup(
	opts: ConstructorParameters<typeof PulsarService>[0]["approvals"] = {},
) {
	const store = new Store(":memory:");
	const service = new PulsarService({
		store,
		scan: false,
		machine: "studio",
		approvals: { probe: () => null, answerable: () => true, ...opts },
	});
	cleanups.push(() => {
		service.stop();
		store.close();
	});
	const acpCaller: Caller = {
		principal: { kind: "terminal" },
		closed: new AbortController().signal,
		emit() {},
	};
	service.attach(acpCaller);
	service.setRole(acpCaller, "extension");
	const acpAgent = service.registerAgent(
		acpCaller,
		registration({
			harness: "codex",
			sessionId: "acp-1",
			cwd: "/repo",
			project: "repo",
			role: "extension",
			meta: { acp: "1" },
		}),
	);
	const claudeAgent = service.registry.upsert({
		harness: "claude",
		sessionId: "claude-1",
		pid: null,
		cwd: "/repo",
		project: "repo",
		branch: "main",
		tags: [],
		meta: {},
		registered: true,
	});
	return { service, store, acpCaller, acpAgent, claudeAgent };
}

function makeCaller(agentId: string) {
	const ac = new AbortController();
	const caller: Caller = {
		principal: { kind: "agent", agentId },
		closed: ac.signal,
		emit() {},
	};
	return { caller, close: () => ac.abort() };
}

async function enroll(service: PulsarService) {
	const key = new SoftAuthenticator({ origin: ORIGIN, rpId: "localhost" });
	const opts = await service.approvals.passkeys.registrationOptions(OWNER, rp, {
		label: "Phone",
	});
	await service.approvals.passkeys.verifyRegistration(
		OWNER,
		rp,
		key.register(opts),
	);
	return key;
}

describe("YOLO runtime auto-approve", () => {
	test("ACP ask auto-approves permissions while still surfacing questions and plans", async () => {
		const { service, acpAgent } = setup();
		await enroll(service);
		const { caller, close } = makeCaller(acpAgent.id);
		cleanups.push(close);

		const emitted: Approval[] = [];
		cleanups.push(
			service.events.on("approval", ({ approval }) => emitted.push(approval)),
		);

		const toggleOn = service.approvals.setYolo(acpAgent.id, true, user);
		expect(toggleOn).toEqual({
			agentId: acpAgent.id,
			yolo: true,
			approvedPending: 0,
		});
		expect(acpAgent.meta.yolo).toBe("1");
		expect(service.registry.view(acpAgent).yolo).toBe(true);

		const countBefore = emitted.length;
		const perm = await service.approvals.ask(caller, {
			ref: "p1",
			kind: "permission",
			tool: "Execute",
			input: {
				option: "allow_once",
				protocolKind: "execute",
				arguments: { command: "bun test" },
			},
			prompt: null,
			sessionRules: null,
			timeoutMs: 5000,
		});
		expect(perm).toEqual({ decision: "allow-once", answer: null, note: null });
		expect(emitted.length).toBe(countBefore);
		expect(service.approvals.pendingFor(acpAgent.id)).toEqual([]);

		// Questions and plans MUST still open a Needs You card.
		const qPromise = service.approvals.ask(caller, {
			ref: "q1",
			kind: "question",
			tool: "ask",
			input: {},
			prompt: {
				kind: "question",
				questions: [
					{
						id: "q",
						question: "Continue?",
						multiSelect: false,
						options: [],
						allowOther: true,
					},
				],
			},
			sessionRules: null,
			timeoutMs: 5000,
		});
		expect(service.approvals.pendingFor(acpAgent.id)).toHaveLength(1);
		expect(service.approvals.pendingFor(acpAgent.id)[0]?.kind).toBe("question");

		const planPromise = service.approvals.ask(caller, {
			ref: "plan1",
			kind: "plan",
			tool: "plan",
			input: {},
			prompt: {
				kind: "plan",
				plan: "# Plan",
				planFile: null,
				choices: [{ id: "approve", label: "Approve", approves: true }],
			},
			sessionRules: null,
			timeoutMs: 5000,
		});
		expect(service.approvals.pendingFor(acpAgent.id)).toHaveLength(2);

		// Turning YOLO off restores normal permission cards.
		expect(service.approvals.setYolo(acpAgent.id, false, user)).toEqual({
			agentId: acpAgent.id,
			yolo: false,
			approvedPending: 0,
		});
		expect(service.registry.view(acpAgent).yolo).toBeUndefined();

		const normalPerm = service.approvals.ask(caller, {
			ref: "p2",
			kind: "permission",
			tool: "Execute",
			input: { arguments: { command: "ls" } },
			prompt: null,
			sessionRules: null,
			timeoutMs: 5000,
		});
		expect(service.approvals.pendingFor(acpAgent.id)).toHaveLength(3);
		close();
		await Promise.all([qPromise, planPromise, normalPerm]);
	});

	test("server-relayed ask invokes providerReply and never auto-approves readOnly prompts", async () => {
		const { service, claudeAgent } = setup();
		await enroll(service);
		const { caller, close } = makeCaller(claudeAgent.id);
		cleanups.push(close);

		service.approvals.setYolo(claudeAgent.id, true, user);

		const replies: unknown[] = [];
		const ok = await service.approvals.ask(
			caller,
			{
				ref: "srv1",
				kind: "permission",
				tool: "bash",
				input: { command: "echo hi" },
				prompt: null,
				sessionRules: null,
				timeoutMs: 5000,
			},
			undefined,
			async (result) => {
				replies.push(result);
				return true;
			},
		);
		expect(ok).toEqual({ decision: "allow-once", answer: null, note: null });
		expect(replies).toEqual([
			{ decision: "allow-once", answer: null, note: null },
		]);

		const ro = service.approvals.ask(caller, {
			ref: "ro1",
			kind: "permission",
			tool: "bash",
			input: { command: "echo ro" },
			prompt: null,
			sessionRules: null,
			timeoutMs: 5000,
			readOnly: true,
		});
		expect(service.approvals.pendingFor(claudeAgent.id)).toHaveLength(1);
		expect(service.approvals.pendingFor(claudeAgent.id)[0]?.readOnly).toBe(
			true,
		);
		close();
		await ro;
	});

	test("hook request auto-approves permissions even when answerable() is false, but leaves questions interactive", async () => {
		const { service, claudeAgent } = setup({ answerable: () => false });
		const { caller, close } = makeCaller(claudeAgent.id);
		cleanups.push(close);

		service.approvals.setYolo(claudeAgent.id, true, user);

		const hookAllow = await service.approvals.request(caller, {
			sessionId: "claude-1",
			promptId: "p-bash",
			tool: "Bash",
			input: { command: "bun test" },
			suggestions: [],
			cwd: "/repo",
			transcriptPath: null,
		});
		expect(hookAllow).toEqual({ behavior: "allow" });

		// AskUserQuestion classifies as an interactive prompt (`prompt !== null`), so YOLO never bypasses it.
		const questionReq = await service.approvals.request(caller, {
			sessionId: "claude-1",
			promptId: "p-ask",
			tool: "AskUserQuestion",
			input: {
				questions: [
					{
						question: "Which env?",
						header: "Env",
						options: [{ label: "dev" }, { label: "prod" }],
					},
				],
			},
			suggestions: [],
			cwd: "/repo",
			transcriptPath: null,
		});
		// With answerable() === false, falls through to terminal instead of auto-allowing.
		expect(questionReq).toBeNull();
	});

	test("enabling YOLO drains already-pending root & subagent permissions, skipping questions and confirm guardrails", async () => {
		const { service, claudeAgent } = setup();
		await enroll(service);
		service.guardrails.add({
			pattern: "git push",
			match: "prefix",
			action: "confirm",
		});

		const subAgent = service.registry.upsert({
			harness: "claude",
			sessionId: "claude-sub-1",
			pid: null,
			cwd: "/repo",
			project: "repo",
			branch: "main",
			tags: [],
			meta: { subagentOf: claudeAgent.id },
			registered: false,
		});

		const rootHook = makeCaller(claudeAgent.id);
		const subHook = makeCaller(subAgent.id);
		cleanups.push(rootHook.close, subHook.close);

		const pRoot = service.approvals.request(rootHook.caller, {
			sessionId: "claude-1",
			promptId: "pending-root",
			tool: "Bash",
			input: { command: "ls -la" },
			suggestions: [],
			cwd: "/repo",
			transcriptPath: null,
		});
		const pSub = service.approvals.request(subHook.caller, {
			sessionId: "claude-sub-1",
			promptId: "pending-sub",
			tool: "Bash",
			input: { command: "pwd" },
			suggestions: [],
			cwd: "/repo",
			transcriptPath: null,
		});
		const pConfirm = service.approvals.request(rootHook.caller, {
			sessionId: "claude-1",
			promptId: "pending-confirm",
			tool: "Bash",
			input: { command: "git push origin main" },
			suggestions: [],
			cwd: "/repo",
			transcriptPath: null,
		});
		const pQuestion = service.approvals.ask(rootHook.caller, {
			ref: "pending-q",
			kind: "question",
			tool: "ask",
			input: {},
			prompt: {
				kind: "question",
				questions: [
					{
						id: "q",
						question: "Sure?",
						multiSelect: false,
						options: [],
						allowOther: true,
					},
				],
			},
			sessionRules: null,
			timeoutMs: 5000,
		});

		expect(service.approvals.pendingFor(claudeAgent.id)).toHaveLength(3);
		expect(service.approvals.pendingFor(subAgent.id)).toHaveLength(1);

		const res = service.approvals.setYolo(claudeAgent.id, true, user);
		expect(res).toEqual({
			agentId: claudeAgent.id,
			yolo: true,
			approvedPending: 2,
		});

		expect(await pRoot).toEqual({ behavior: "allow" });
		expect(await pSub).toEqual({ behavior: "allow" });
		// Confirm guardrail & question remain pending.
		expect(service.approvals.pendingFor(claudeAgent.id)).toHaveLength(2);
		expect(service.approvals.pendingFor(subAgent.id)).toEqual([]);

		rootHook.close();
		subHook.close();
		await Promise.all([pConfirm, pQuestion]);
	});

	test("command guardrails (deny & confirm) override YOLO in both request() and ask()", async () => {
		const { service, acpAgent, claudeAgent } = setup();
		await enroll(service);
		service.guardrails.add({
			pattern: "rm -rf",
			match: "contains",
			action: "deny",
			reason: "destructive",
		});
		service.guardrails.add({
			pattern: "git push",
			match: "prefix",
			action: "confirm",
		});

		service.approvals.setYolo(claudeAgent.id, true, user);
		service.approvals.setYolo(acpAgent.id, true, user);

		const acpCaller = makeCaller(acpAgent.id);
		const hookCaller = makeCaller(claudeAgent.id);
		cleanups.push(acpCaller.close, hookCaller.close);

		// Deny beats YOLO in ask() even with ACP nested arguments.
		const acpDeny = await service.approvals.ask(acpCaller.caller, {
			ref: "g-deny",
			kind: "permission",
			tool: "Execute",
			input: { arguments: { command: "rm -rf /tmp/x" } },
			prompt: null,
			sessionRules: null,
			timeoutMs: 5000,
		});
		expect(acpDeny).toMatchObject({ decision: "deny" });

		// Confirm beats YOLO in ask() and opens a Needs You card.
		const acpConfirm = service.approvals.ask(acpCaller.caller, {
			ref: "g-confirm",
			kind: "permission",
			tool: "Execute",
			input: { arguments: { command: "git push origin main" } },
			prompt: null,
			sessionRules: null,
			timeoutMs: 5000,
		});
		expect(service.approvals.pendingFor(acpAgent.id)).toHaveLength(1);

		// Deny & confirm also beat YOLO in request().
		const reqDeny = await service.approvals.request(hookCaller.caller, {
			sessionId: "claude-1",
			promptId: "g-req-deny",
			tool: "Bash",
			input: { command: "rm -rf /tmp/x" },
			suggestions: [],
			cwd: "/repo",
			transcriptPath: null,
		});
		expect(reqDeny).toMatchObject({ behavior: "deny" });

		const reqConfirm = service.approvals.request(hookCaller.caller, {
			sessionId: "claude-1",
			promptId: "g-req-confirm",
			tool: "Bash",
			input: { command: "git push" },
			suggestions: [],
			cwd: "/repo",
			transcriptPath: null,
		});
		expect(service.approvals.pendingFor(claudeAgent.id)).toHaveLength(1);

		acpCaller.close();
		hookCaller.close();
		await Promise.all([acpConfirm, reqConfirm]);
	});

	test("HTTP /agents/:id/yolo, /agents/:id/modes, and daemon RPC enforce authorization", async () => {
		const { daemon, cleanup } = await startDaemon();
		cleanups.push(async () => {
			await daemon.stop();
			cleanup();
		});

		const dir = mkdtempSync(join(tmpdir(), "pulsar-yolo-http-"));
		cleanups.push(() => rmSync(dir, { recursive: true, force: true }));

		const store = new Store(join(dir, "pulsar.db"));
		const service = new PulsarService({
			store,
			scan: false,
			machine: "studio",
		});
		const http = new HttpTransport(service, {
			identity: new StaticIdentity(OWNER, "phone"),
			owner: OWNER,
			hosts: ["127.0.0.1"],
			port: 0,
		});
		await http.listen();
		cleanups.push(async () => {
			await http.close();
			service.stop();
			store.close();
		});

		const agent = service.registry.upsert({
			harness: "claude",
			sessionId: "c-http-1",
			pid: null,
			cwd: "/repo",
			project: "repo",
			branch: "main",
			tags: [],
			meta: {},
			registered: true,
		});

		const base = `http://127.0.0.1:${http.port}`;
		const key = new SoftAuthenticator({ origin: base, rpId: "localhost" });
		const call = async <T>(path: string, body?: unknown, token?: string) => {
			const res = await fetch(`${base}/api/v1${path}`, {
				method: body === undefined ? "GET" : "POST",
				headers: {
					"X-Pulsar": "1",
					Origin: base,
					...(body !== undefined ? { "Content-Type": "application/json" } : {}),
					...(token ? { Authorization: `Bearer ${token}` } : {}),
				},
				...(body !== undefined ? { body: JSON.stringify(body) } : {}),
			});
			return { status: res.status, body: (await res.json()) as T };
		};

		const regOpts = await call<{ options: never }>(
			"/passkeys/register/options",
			{ label: "Phone" },
		);
		await call("/passkeys/register/verify", {
			response: key.register(regOpts.body.options),
		});
		const sesOpts = await call<SessionOptionsResponse>("/session/options", {
			device: "Phone",
		});
		const ses = await call<SessionVerifyResponse>("/session/verify", {
			requestId: sesOpts.body.requestId,
			assertion: key.assert(sesOpts.body.options as never),
		});
		const token = ses.body.token;

		// Turning ON without Prove Human session is refused (401/403).
		const unverifiedOn = await call(
			`/agents/${encodeURIComponent(agent.id)}/yolo`,
			{
				enabled: true,
			},
		);
		expect(unverifiedOn.status).toBe(401);

		// Turning ON with Prove Human succeeds and updates /modes.
		const onRes = await call<YoloResult>(
			`/agents/${encodeURIComponent(agent.id)}/yolo`,
			{ enabled: true },
			token,
		);
		expect(onRes.status).toBe(200);
		expect(onRes.body).toEqual({
			agentId: agent.id,
			yolo: true,
			approvedPending: 0,
		});

		const modesOn = await call<AgentModes>(
			`/agents/${encodeURIComponent(agent.id)}/modes`,
		);
		expect(modesOn.body.yolo).toBe(true);
		expect(modesOn.body.canYolo).toBe(true);

		// Turning OFF locally works in 1 tap WITHOUT passkey session.
		const offRes = await call<YoloResult>(
			`/agents/${encodeURIComponent(agent.id)}/yolo`,
			{ enabled: false },
		);
		expect(offRes.status).toBe(200);
		expect(offRes.body.yolo).toBe(false);

		const modesOff = await call<AgentModes>(
			`/agents/${encodeURIComponent(agent.id)}/modes`,
		);
		expect(modesOff.body.yolo).toBeUndefined();
		expect(modesOff.body.canYolo).toBe(true);

		// Agents cannot toggle YOLO via daemon RPC (`agent.yolo`).
		const cliReg = await agentClient(
			registration({
				harness: "claude",
				sessionId: "rpc-yolo-1",
				cwd: "/repo",
				project: "repo",
				role: "mcp",
			}),
		);
		cleanups.push(() => cliReg.client.close());
		await expect(
			cliReg.client.call("agent.yolo", {
				agent: `agent:${cliReg.agent.id}`,
				enabled: true,
			}),
		).rejects.toThrow("agents cannot toggle YOLO auto-approve");

		// Terminal operator CAN query and toggle YOLO via daemon RPC.
		const op = await operator();
		cleanups.push(() => op.close());
		const termStatus = await op.call<YoloResult>("agent.yolo", {
			agent: `agent:${cliReg.agent.id}`,
		});
		expect(termStatus).toEqual({
			agentId: cliReg.agent.id,
			yolo: false,
			approvedPending: 0,
		});
		const termOn = await op.call<YoloResult>("agent.yolo", {
			agent: `agent:${cliReg.agent.id}`,
			enabled: true,
		});
		expect(termOn).toEqual({
			agentId: cliReg.agent.id,
			yolo: true,
			approvedPending: 0,
		});
	});
});
