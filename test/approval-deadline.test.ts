import { afterEach, describe, expect, test } from "bun:test";
import { giveUpMs, hookTimeoutArg } from "../src/hook.ts";
import {
	APPROVAL_TIMEOUT_MS,
	type ApprovalRequest,
	approvalDeadlineMs,
} from "../src/service/approvals.ts";
import type { Caller } from "../src/service/caller.ts";
import type { PulsarService } from "../src/service/index.ts";
import { createServiceRig } from "./http-harness.ts";

const cleanups: (() => void)[] = [];
afterEach(() => {
	for (const c of cleanups.splice(0)) c();
});

function setup(
	opts: ConstructorParameters<typeof PulsarService>[0]["approvals"] = {},
	pid: number | null = null,
) {
	const rig = createServiceRig({
		service: {
			approvals: { probe: () => null, answerable: () => true, ...opts },
		},
	});
	cleanups.push(rig.close);
	const agent = rig.seedAgent({
		harness: "claude",
		sessionId: "sess-1",
		pid,
		cwd: "/repo",
		project: "repo",
		registered: true,
	});
	return { service: rig.service, agent };
}

const BASH: ApprovalRequest = {
	sessionId: "sess-1",
	promptId: "turn-1",
	tool: "Bash",
	input: { command: "git init -q", description: "init" },
	suggestions: [],
	cwd: "/repo",
	transcriptPath: null,
};

function ask(service: PulsarService, agentId: string, req: ApprovalRequest) {
	const ac = new AbortController();
	const caller: Caller = {
		principal: { kind: "agent", agentId },
		closed: ac.signal,
		emit() {},
	};
	const decision = service.approvals.request(caller, req);
	const ap = service.approvals.pendingFor(agentId).at(-1)!;
	cleanups.push(() => ac.abort());
	return { decision, ap, close: () => ac.abort() };
}

describe("approval deadline follows hook timeout and tracks terminal fallback", () => {
	test("hookTimeoutArg, approvalDeadlineMs & giveUpMs bounds", () => {
		for (const [s, ms] of [
			[3600, 3_540_000],
			[600, 540_000],
			[60, 54_000],
			[86_400, 86_340_000],
			[30 * 86_400, 2 ** 31 - 1],
			[null, 540_000],
		] as const)
			expect(approvalDeadlineMs(s, APPROVAL_TIMEOUT_MS)).toBe(ms);
		for (const [argv, out] of [
			[["--timeout", "3600"], 3600],
			[[], null],
			[["--timeout", "soon"], null],
			[["--timeout", "-5"], null],
		] as const)
			expect(hookTimeoutArg([...argv])).toBe(out);
		for (const [s, ms] of [
			[86_400, 86_380_000],
			[3600, 3_580_000],
			[null, 3_580_000],
			[10, 1000],
			[30 * 86_400, 2 ** 31 - 1],
		] as const)
			expect(giveUpMs(s)).toBe(ms);
	});

	test("re-asked preserves elapsed time, drops under 5s left, tracks expiry & stop reason", async () => {
		const { service, agent } = setup();
		const again = ask(service, agent.id, {
			...BASH,
			hookTimeoutS: 3600,
			elapsedMs: 600_000,
		});
		expect(again.ap.expiresAt - again.ap.createdAt).toBe(2_940_000);
		const day = ask(service, agent.id, {
			...BASH,
			promptId: "turn-2",
			hookTimeoutS: 86_400,
			elapsedMs: 3_600_000,
		});
		expect(day.ap.expiresAt - day.ap.createdAt).toBe(82_740_000);
		const old = ask(service, agent.id, { ...BASH, promptId: "turn-3" });
		expect(old.ap.expiresAt - old.ap.createdAt).toBe(APPROVAL_TIMEOUT_MS);

		const before = service.approvals.pendingFor(agent.id).length;
		const caller: Caller = {
			principal: { kind: "agent", agentId: agent.id },
			closed: new AbortController().signal,
			emit() {},
		};
		expect(
			await service.approvals.request(caller, {
				...BASH,
				hookTimeoutS: 600,
				elapsedMs: 537_000,
			}),
		).toBeNull();
		expect(service.approvals.pendingFor(agent.id).length).toBe(before);

		service.approvals.stop();
		expect(await again.decision).toBeNull();
		expect(service.approvals.stopping).toBe(true);
		expect(service.approvals.get(again.ap.requestId)).toMatchObject({
			state: "expired",
			outcome: expect.stringMatching(/^Closed: Pulsar restarted · /),
		});
		expect(service.approvals.expiredBefore(agent, Date.now())).toBeNull();
	});

	test("oldHookSessions clears once agent reports --timeout", () => {
		const { service, agent } = setup({}, process.pid);
		ask(service, agent.id, BASH);
		expect(service.approvals.oldHookSessions()).toEqual([
			{ name: agent.name, pid: process.pid },
		]);
		ask(service, agent.id, { ...BASH, promptId: "t2", hookTimeoutS: 3600 });
		expect(service.approvals.oldHookSessions()).toEqual([]);
	});

	test("terminal wait reflects expired, sibling-process, active-approval & not-sent states", async () => {
		const TERMINAL = {
			reason: "terminal" as const,
			detail: "Waiting in the terminal: permission prompt",
		};
		const { service, agent } = setup({ timeoutMs: 20 });
		const a = ask(service, agent.id, BASH);
		expect(await a.decision).toBeNull();
		service.registry.setNeedsYou(agent.id, TERMINAL);
		const item0 = service.app.views.attention().items[0]!;
		expect(item0.approval).toBeUndefined();
		expect(item0).toMatchObject({
			kind: "terminal",
			terminal: {
				why: "expired",
				approval: { input: BASH.input, state: "expired" },
			},
		});

		const sib = setup({ timeoutMs: 20 }, process.pid);
		const sibling = sib.service.registry.upsert({
			harness: "claude",
			sessionId: "sess-0",
			pid: process.pid,
			cwd: "/repo",
			project: "repo",
			branch: "main",
			tags: [],
			meta: {},
			registered: true,
		});
		expect(
			await ask(sib.service, sibling.id, { ...BASH, sessionId: "sess-0" })
				.decision,
		).toBeNull();
		sib.service.registry.setNeedsYou(sib.agent.id, TERMINAL);
		expect(
			sib.service.app.views
				.attention()
				.items.find((i) => i.agent.id === sib.agent.id)?.terminal?.why,
		).toBe("expired");

		const active = setup();
		const pending = ask(active.service, active.agent.id, BASH);
		active.service.registry.setNeedsYou(active.agent.id, TERMINAL);
		const activeItem = active.service.app.views
			.attention()
			.items.find((r) => r.agent.id === active.agent.id)!;
		expect(activeItem.terminal).toBeUndefined();
		expect(activeItem).toMatchObject({
			kind: "approval",
			approval: { state: "pending" },
		});
		pending.close();
		await pending.decision;

		const none = setup();
		none.service.registry.setNeedsYou(none.agent.id, TERMINAL);
		expect(none.service.app.views.attention().items[0]!.terminal).toEqual({
			why: "not-sent",
		});

		const local = setup();
		const b = ask(local.service, local.agent.id, BASH);
		b.close();
		expect(await b.decision).toBeNull();
		local.service.registry.setNeedsYou(local.agent.id, TERMINAL);
		expect(local.service.app.views.attention().items[0]!.terminal?.why).toBe(
			"not-sent",
		);

		let now = Date.now();
		const late = setup({ timeoutMs: 20, now: () => now });
		expect(await ask(late.service, late.agent.id, BASH).decision).toBeNull();
		now += 600_000;
		expect(late.service.approvals.expiredBefore(late.agent, now)).toBeNull();
		expect(
			late.service.approvals.expiredBefore(late.agent, now - 600_000 + 2_000),
		).not.toBeNull();
	});
});
