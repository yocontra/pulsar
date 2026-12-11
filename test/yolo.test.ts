import { afterEach, describe, expect, test } from "bun:test";
import type { AgentModes, Approval, YoloResult } from "../src/http/wire.ts";
import type { Caller, Principal } from "../src/service/caller.ts";
import { PulsarService } from "../src/service/index.ts";
import { Store } from "../src/store.ts";
import {
	agentClient,
	operator,
	registration,
	rejectionOf,
	startDaemon,
} from "./helpers.ts";
import { createHttpRig } from "./http-harness.ts";

const user: Principal = {
		kind: "human",
		login: "me@example.com",
		node: "phone",
		os: "iOS",
		verified: true,
	},
	cleanups: (() => void | Promise<void>)[] = [];
afterEach(async () => {
	for (const c of cleanups.splice(0).reverse()) await c();
});

function setup(
	opts: ConstructorParameters<typeof PulsarService>[0]["approvals"] = {},
) {
	const store = new Store(":memory:"),
		service = new PulsarService({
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
		),
		claudeAgent = service.registry.upsert({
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
	return { service, acpAgent, claudeAgent };
}
function makeCaller(agentId: string) {
	const ac = new AbortController();
	cleanups.push(() => ac.abort());
	return {
		caller: {
			principal: { kind: "agent", agentId },
			closed: ac.signal,
			emit() {},
		} as Caller,
		close: () => ac.abort(),
	};
}
const hookReq = (
	service: PulsarService,
	caller: Caller,
	promptId: string,
	tool: string,
	input: Record<string, unknown>,
	sessionId = "claude-1",
) =>
	service.approvals.request(caller, {
		sessionId,
		promptId,
		tool,
		input,
		suggestions: [],
		cwd: "/repo",
		transcriptPath: null,
	});

describe("YOLO runtime auto-approve", () => {
	test("ACP ask, unanswerable skip, hook drain & guardrails", async () => {
		const { service, acpAgent } = setup(),
			{ caller, close } = makeCaller(acpAgent.id),
			emitted: Approval[] = [];
		cleanups.push(
			service.events.on("approval", ({ approval }) => emitted.push(approval)),
		);
		expect(service.approvals.setYolo(acpAgent.id, true, user)).toEqual({
			agentId: acpAgent.id,
			yolo: true,
			approvedPending: 0,
		});
		expect([
			service.registry.view(acpAgent).yolo,
			await service.approvals.ask(caller, {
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
			}),
			emitted,
		]).toEqual([
			true,
			{ decision: "allow-once", answer: null, note: null },
			[],
		]);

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
		expect([
			service.approvals.pendingFor(acpAgent.id).length,
			service.approvals.setYolo(acpAgent.id, false, user).yolo,
		]).toEqual([1, false]);
		close();
		await qPromise;

		const unans = setup({ answerable: () => false }),
			uc = makeCaller(unans.claudeAgent.id);
		unans.service.approvals.setYolo(unans.claudeAgent.id, true, user);
		expect([
			await hookReq(unans.service, uc.caller, "p-bash", "Bash", {
				command: "bun test",
			}),
			await hookReq(unans.service, uc.caller, "p-ask", "AskUserQuestion", {
				questions: [
					{ question: "Env?", header: "Env", options: [{ label: "dev" }] },
				],
			}),
		]).toEqual([{ behavior: "allow" }, null]);

		const drain = setup();
		drain.service.guardrails.add({
			pattern: "git push",
			match: "prefix",
			action: "confirm",
		});
		drain.service.guardrails.add({
			pattern: "rm -rf",
			match: "contains",
			action: "deny",
			reason: "destructive",
		});
		const subAgent = drain.service.registry.upsert({
				harness: "claude",
				sessionId: "claude-sub-1",
				pid: null,
				cwd: "/repo",
				project: "repo",
				branch: "main",
				tags: [],
				meta: { subagentOf: drain.claudeAgent.id },
				registered: false,
			}),
			rootHook = makeCaller(drain.claudeAgent.id),
			subHook = makeCaller(subAgent.id),
			pRoot = hookReq(drain.service, rootHook.caller, "pending-root", "Bash", {
				command: "ls -la",
			}),
			pSub = hookReq(
				drain.service,
				subHook.caller,
				"pending-sub",
				"Bash",
				{ command: "pwd" },
				"claude-sub-1",
			),
			pConfirm = hookReq(
				drain.service,
				rootHook.caller,
				"pending-confirm",
				"Bash",
				{ command: "git push origin main" },
			);
		expect(
			drain.service.approvals.setYolo(drain.claudeAgent.id, true, user)
				.approvedPending,
		).toBe(2);
		expect([
			await pRoot,
			await pSub,
			drain.service.approvals.pendingFor(drain.claudeAgent.id).length,
		]).toEqual([{ behavior: "allow" }, { behavior: "allow" }, 1]);
		expect(
			await hookReq(drain.service, rootHook.caller, "g-req-deny", "Bash", {
				command: "rm -rf /tmp/x",
			}),
		).toMatchObject({ behavior: "deny" });
		rootHook.close();
		subHook.close();
		await pConfirm;
	});

	test("HTTP /agents/:id/yolo, /agents/:id/modes & daemon RPC enforce authorization", async () => {
		const { daemon, cleanup } = await startDaemon();
		cleanups.push(async () => {
			await daemon.stop();
			cleanup();
		});
		const rig = await createHttpRig({ prefix: "yolo-http", tempDir: true });
		cleanups.push(rig.close);

		const dialogsOnly = rig.attachExtension({
			harness: "pi",
			sessionId: "dialogs-only",
		});
		expect(await rig.service.controls.canYolo(dialogsOnly.agent)).toBe(false);
		const { agent } = rig.attachExtension({
				harness: "pi",
				sessionId: "c-http-1",
				capabilities: ["approvals"],
				cwd: "/repo",
				project: "repo",
			}),
			{ token } = await rig.startSession({ label: "Phone" }),
			enc = encodeURIComponent(agent.id);
		expect(
			(await rig.post(`/agents/${enc}/yolo`, { enabled: true })).status,
		).toBe(401);
		const onRes = await rig.postAs<YoloResult>(
			`/agents/${enc}/yolo`,
			{ enabled: true },
			token,
		);
		expect([
			onRes.status,
			onRes.body.yolo,
			(await rig.json<AgentModes>(`/agents/${enc}/modes`)).body.yolo,
			(await rig.post<YoloResult>(`/agents/${enc}/yolo`, { enabled: false }))
				.body.yolo,
			(await rig.json<AgentModes>(`/agents/${enc}/modes`)).body.yolo,
		]).toEqual([200, true, true, false, undefined]);

		const cliReg = await agentClient(
			registration({
				harness: "pi",
				sessionId: "rpc-yolo-1",
				capabilities: ["approvals"],
				cwd: "/repo",
				project: "repo",
				role: "extension",
			}),
		);
		cleanups.push(() => cliReg.client.close());
		expect(
			(
				await rejectionOf(
					cliReg.client.call("agent.yolo", {
						agent: `agent:${cliReg.agent.id}`,
						enabled: true,
					}),
				)
			).message,
		).toContain("agents cannot toggle YOLO auto-approve");
		const op = await operator();
		cleanups.push(() => op.close());
		expect([
			(
				await op.call<YoloResult>("agent.yolo", {
					agent: `agent:${cliReg.agent.id}`,
				})
			).yolo,
			(
				await op.call<YoloResult>("agent.yolo", {
					agent: `agent:${cliReg.agent.id}`,
					enabled: true,
				})
			).yolo,
		]).toEqual([false, true]);
	});
});

test("managed child pickers use only a unique one-time grant before and after enabling YOLO", async () => {
	const { service, acpAgent } = setup();
	const { caller } = makeCaller(acpAgent.id);
	const child = {
		...acpAgent,
		id: `${acpAgent.id}/sub:child`,
		meta: { subagentOf: acpAgent.id, acpChild: "1" },
	};
	const ask = (ref: string, duplicate = false) =>
		service.approvals.ask(
			caller,
			{
				kind: "select",
				tool: "Execute",
				timeoutMs: null,
				ref,
				sessionRules: null,
				input: {
					arguments: { command: "true" },
					acpPermissionOptions: [
						{ kind: "allow_once" },
						{ kind: duplicate ? "allow_once" : "reject_always" },
					],
				},
				prompt: {
					kind: "select",
					title: "Choose",
					options: [{ label: "Once" }, { label: "Other" }],
				},
			},
			child,
		);
	const pending = ask("first");
	expect(
		service.approvals.setYolo(acpAgent.id, true, user).approvedPending,
	).toBe(1);
	for (const result of [await pending, await ask("second")])
		expect(result?.decision).toBe("allow-once");
	const ambiguous = ask("third", true);
	expect(service.approvals.pendingFor(child.id)).toHaveLength(1);
	expect(
		service.approvals.setYolo(acpAgent.id, true, user).approvedPending,
	).toBe(0);
	service.approvals.answeredLocally(caller, "third", child);
	expect(await ambiguous).toBeNull();
});
