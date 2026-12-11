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
const TERMINAL = {
	reason: "terminal" as const,
	detail: "Waiting in the terminal: permission prompt",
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
		expect([
			approvalDeadlineMs(3600, APPROVAL_TIMEOUT_MS),
			approvalDeadlineMs(30 * 86_400, APPROVAL_TIMEOUT_MS),
			approvalDeadlineMs(null, APPROVAL_TIMEOUT_MS),
			hookTimeoutArg(["--timeout", "3600"]),
			hookTimeoutArg(["--timeout", "-5"]),
			giveUpMs(86_400),
			giveUpMs(null),
			giveUpMs(10),
		]).toEqual([
			3_540_000,
			2 ** 31 - 1,
			540_000,
			3600,
			null,
			86_380_000,
			3_580_000,
			1000,
		]);
	});

	test("re-asked preserves elapsed time, oldHookSessions & terminal wait fallback states", async () => {
		const { service, agent } = setup({}, process.pid);
		ask(service, agent.id, BASH);
		expect(service.approvals.oldHookSessions()).toEqual([
			{ name: agent.name, pid: process.pid },
		]);
		const again = ask(service, agent.id, {
			...BASH,
			promptId: "t2",
			hookTimeoutS: 3600,
			elapsedMs: 600_000,
		});
		expect(service.approvals.oldHookSessions()).toEqual([]);
		expect(again.ap.expiresAt - again.ap.createdAt).toBe(2_940_000);

		const before = service.approvals.pendingFor(agent.id).length;
		expect(
			await service.approvals.request(
				{
					principal: { kind: "agent", agentId: agent.id },
					closed: new AbortController().signal,
					emit() {},
				},
				{ ...BASH, hookTimeoutS: 600, elapsedMs: 537_000 },
			),
		).toBeNull();
		expect(service.approvals.pendingFor(agent.id).length).toBe(before);

		service.approvals.stop();
		expect(await again.decision).toBeNull();
		expect(service.approvals.stopping).toBe(true);
		expect(service.approvals.get(again.ap.requestId)).toMatchObject({
			state: "expired",
			outcome: expect.stringMatching(/^Closed: Pulsar restarted · /),
		});

		const sib = setup({ timeoutMs: 20 }, process.pid);
		expect(await ask(sib.service, sib.agent.id, BASH).decision).toBeNull();
		sib.service.registry.setNeedsYou(sib.agent.id, TERMINAL);
		expect(
			sib.service.app.views
				.attention()
				.items.find((i) => i.agent.id === sib.agent.id)?.terminal,
		).toMatchObject({
			why: "expired",
			approval: { input: BASH.input, state: "expired" },
		});

		const active = setup();
		const pending = ask(active.service, active.agent.id, BASH);
		active.service.registry.setNeedsYou(active.agent.id, TERMINAL);
		const item = active.service.app.views
			.attention()
			.items.find((r) => r.agent.id === active.agent.id);
		expect(item).toMatchObject({
			kind: "approval",
			approval: { state: "pending" },
		});
		expect(item?.terminal).toBeUndefined();
		pending.close();
		await pending.decision;

		const none = setup();
		none.service.registry.setNeedsYou(none.agent.id, TERMINAL);
		expect(none.service.app.views.attention().items[0]!.terminal).toEqual({
			why: "not-sent",
		});

		let now = Date.now();
		const late = setup({ timeoutMs: 20, now: () => now });
		expect(await ask(late.service, late.agent.id, BASH).decision).toBeNull();
		now += 600_000;
		expect([
			late.service.approvals.expiredBefore(late.agent, now),
			Boolean(
				late.service.approvals.expiredBefore(late.agent, now - 600_000 + 2_000),
			),
		]).toEqual([null, true]);
	});
});
