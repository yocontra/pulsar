import { afterEach, describe, expect, test } from "bun:test";
import {
	macOutcome,
	nativeProvider,
	polkitOutcome,
	promptText,
	windowsOutcome,
} from "../src/presence/native.ts";
import { OPERATOR_ID, type Principal } from "../src/service/caller.ts";
import { EnrollGate } from "../src/service/enroll.ts";
import type { PulsarService } from "../src/service/index.ts";
import { errorCodeOf as code, until } from "./helpers.ts";
import { createServiceRig } from "./http-harness.ts";
import { FakePresence, fakeCaller } from "./presence-fake.ts";
import type { SoftAuthenticator } from "./webauthn.ts";

const ORIGIN = "http://localhost:4100";
const rp = { rpId: "localhost", origins: [ORIGIN] };
const user: Principal = {
	kind: "human",
	login: "me@example.com",
	node: "phone",
	verified: true,
};
const act = {
	op: "pool.forget",
	text: "forget pulsar-meshnode",
	target: "pulsar-meshnode",
};
const cleanups: (() => void)[] = [];
afterEach(() => {
	for (const c of cleanups.splice(0)) c();
});

function setup(
	o: {
		native?: FakePresence | null;
		answerable?: boolean;
		timeoutMs?: number;
		terminal?: EnrollGate | null;
	} = {},
) {
	const rig = createServiceRig({
		service: {
			approvals: { probe: () => null, answerable: () => o.answerable ?? true },
			presence: {
				native: o.native ?? null,
				terminal: o.terminal ?? null,
				...(o.timeoutMs ? { timeoutMs: o.timeoutMs } : {}),
			},
		},
	});
	cleanups.push(rig.close);
	const agent = rig.seedAgent({
		harness: "claude",
		sessionId: "s1",
		cwd: "/repo",
		project: "repo",
		registered: true,
	});
	return {
		...rig,
		agent,
		enroll: (label?: string) => rig.enrollPasskey({ origin: ORIGIN, label }),
	};
}

async function answer(
	svc: PulsarService,
	auth: SoftAuthenticator,
	id: string,
	confirmed: boolean,
) {
	const a = { kind: "confirm", confirmed };
	const opt = (await svc.approvals.options(user, rp, id, "answer", {
		answer: a,
	})) as { options: { challenge: string } };
	return svc.approvals.decide(user, rp, id, {
		decision: "answer",
		answer: a,
		assertion: auth.assert(opt.options as never),
	});
}

test("native outcomes, prompt sanitization & provider selection", () => {
	expect([
		macOutcome({ ok: true }),
		macOutcome({ ok: false, code: -2 }),
		macOutcome({ ok: false, timeout: true }),
		macOutcome({ ok: false, code: -1004 }),
		windowsOutcome("Verified"),
		windowsOutcome("Canceled"),
		polkitOutcome(0),
		polkitOutcome(3),
		promptText("forget\n\u001b[2Jx\u0007  y"),
		promptText("a".repeat(500)).length,
		nativeProvider("darwin", { PULSAR_NATIVE_PRESENCE: "off" }),
		nativeProvider("darwin", {})?.method,
		nativeProvider("win32", {})?.method,
		nativeProvider("linux", {})?.method,
	]).toEqual([
		"granted",
		"denied",
		"timeout",
		"unavailable",
		"granted",
		"denied",
		"granted",
		"denied",
		"forget [2Jx y",
		300,
		null,
		"Touch ID",
		"Windows Hello",
		"polkit",
	]);
});

describe("presence checks", () => {
	test("native outcomes, timeout, hangup, backoff & anti-forgery", async () => {
		const native = new FakePresence("granted", "denied", "unavailable");
		const { service, agent } = setup({ native, answerable: false });
		const c = fakeCaller({ kind: "agent", agentId: agent.id });
		expect((await service.presence.confirm(c.caller, act)).method).toBe(
			"Touch ID",
		);
		expect(native.shown[0]).toContain(`agent ${agent.name} (claude)`);
		expect(await code(service.presence.confirm(c.caller, act), null)).toBe(
			"denied",
		);
		expect(await code(service.presence.confirm(c.caller, act), null)).toBe(
			"presence_unavailable",
		);

		const tNative = new FakePresence("hang");
		const tRig = setup({ native: tNative, answerable: false, timeoutMs: 40 });
		expect(
			await code(
				tRig.service.presence.confirm(
					fakeCaller({ kind: "agent", agentId: tRig.agent.id }).caller,
					act,
				),
				null,
			),
		).toBe("timeout");
		expect(tNative.aborted).toBe(1);

		const hNative = new FakePresence("hang", "denied");
		const hRig = setup({ native: hNative, answerable: false });
		const hc = fakeCaller({ kind: "agent", agentId: hRig.agent.id });
		const hp = hRig.service.presence.confirm(hc.caller, act);
		await until(() => hNative.shown.length === 1);
		expect(
			await code(hRig.service.presence.confirm(hc.caller, act), null),
		).toBe("rate_limited");
		hc.hangUp();
		expect(await code(hp, null)).toBe("cancelled");

		expect(
			await code(service.presence.confirm(fakeCaller(user).caller, act), null),
		).toBe("forbidden");
		const f = setup({ native: new FakePresence("granted"), answerable: false });
		await f.enroll();
		const kid = f.service.approvals.passkeys.list()[0]!.id;
		const agentP = { kind: "agent" as const, agentId: f.agent.id };
		const proof = await f.service.presence.confirm(
			fakeCaller(agentP).caller,
			act,
		);
		expect(() => f.service.approvals.removePasskey(agentP, kid, proof)).toThrow(
			"removing a passkey needs you to confirm it",
		);
	});

	test("app confirm card, terminal caller, no self-approve & native race", async () => {
		const { service, agent, enroll } = setup();
		const auth = await enroll();
		await enroll("MacBook");
		const target = service.approvals.passkeys
			.list()
			.find((k) => k.label === "MacBook")!;
		const c = fakeCaller({ kind: "agent", agentId: agent.id });
		const rem = service.handle(c.caller, "passkeys.remove", { id: target.id });
		await until(() => service.approvals.pendingFor(agent.id).length === 1);
		const card = service.approvals.pendingFor(agent.id)[0]!;
		expect(card.prompt).toMatchObject({
			kind: "confirm",
			title: `Confirm: remove passkey 'MacBook' (${target.id.slice(0, 8)})`,
		});
		expect((await answer(service, auth, card.requestId, true)).won).toBe(true);
		expect(await rem).toEqual({ removed: true });
		expect(service.approvals.passkeys.list().map((k) => k.label)).toEqual([
			"iPhone",
		]);

		const termP = service.presence.confirm(
			fakeCaller({ kind: "terminal" }).caller,
			act,
		);
		await until(() => service.approvals.pendingFor(OPERATOR_ID).length === 1);
		await answer(
			service,
			auth,
			service.approvals.pendingFor(OPERATOR_ID)[0]!.requestId,
			true,
		);
		expect((await termP).method).toBe("passkey in the app");

		const selfP = service.presence.confirm(c.caller, act);
		await until(() => service.approvals.pendingFor(agent.id).length === 1);
		const selfId = service.approvals.pendingFor(agent.id)[0]!.requestId;
		expect(
			await code(
				service.approvals.decide(
					{ kind: "agent", agentId: agent.id },
					rp,
					selfId,
					{
						decision: "answer",
						answer: { kind: "confirm", confirmed: true },
						assertion: {},
					},
				),
				null,
			),
		).toBe("forbidden");
		c.hangUp();
		expect(await code(selfP, null)).toBe("cancelled");

		const hNative = new FakePresence("hang");
		const h = setup({ native: hNative });
		const hAuth = await h.enroll();
		const hp = h.service.presence.confirm(
			fakeCaller({ kind: "agent", agentId: h.agent.id }).caller,
			act,
		);
		await until(
			() =>
				hNative.shown.length === 1 &&
				h.service.approvals.pendingFor(h.agent.id).length === 1,
		);
		await answer(
			h.service,
			hAuth,
			h.service.approvals.pendingFor(h.agent.id)[0]!.requestId,
			true,
		);
		expect((await hp).method).toBe("passkey in the app");
		expect(hNative.aborted).toBe(1);
	});

	test("terminal word gate & agent refusal", async () => {
		const written: string[] = [];
		let clock = 1_000_000;
		const gate = new EnrollGate({
			ttyOf: (pid) => (pid === 4242 ? "/dev/ttys009" : null),
			agentHost: () => null,
			ownedByUser: () => true,
			processesOn: () => [4242],
			writeTty: (_t, text) => written.push(text),
			now: () => clock,
		});
		const word = () => /type: (\S+)/.exec(written.at(-1) ?? "")?.[1] ?? "";
		const { service, agent } = setup({
			native: new FakePresence("unavailable", "unavailable"),
			answerable: false,
			terminal: gate,
		});
		const c = fakeCaller({ kind: "terminal" });
		const p = service.presence.confirm(c.caller, { ...act, pid: 4242 });
		await until(() => c.events.length === 2);
		const ticket = (c.events[1]!.data as { ticket: string }).ticket;
		const second = fakeCaller({ kind: "terminal" }).caller;
		expect(service.presence.word(second, ticket, "WRONG")).toEqual({
			ok: false,
		});
		clock += 30_000;
		expect(service.presence.word(second, ticket, word())).toEqual({ ok: true });
		expect((await p).method).toBe("the word on your terminal");
		await expect(
			service.presence.confirm(
				fakeCaller({ kind: "agent", agentId: agent.id }).caller,
				{ ...act, pid: 4242 },
			),
		).rejects.toThrow("never falls back to a typed word");
	});
});
