import { afterEach, describe, expect, test } from "bun:test";
import {
	cleanAnswer,
	cleanPrompt,
	SECRET,
} from "../src/harnesses/interactions.ts";
import type { InteractionAnswer } from "../src/http/wire.ts";
import type {
	ApprovalRequest,
	InteractionRequest,
} from "../src/service/approvals.ts";
import type { Caller, Principal } from "../src/service/caller.ts";
import type { PulsarService } from "../src/service/index.ts";
import { errorCodeOf } from "./helpers.ts";
import { createServiceRig } from "./http-harness.ts";
import type { SoftAuthenticator } from "./webauthn.ts";

const ORIGIN = "http://localhost:4100";
const rp = { rpId: "localhost", origins: [ORIGIN] };
const user: Principal = {
	kind: "human",
	login: "me@example.com",
	node: "phone",
	os: "iOS",
	verified: true,
};
const code = (p: Promise<unknown> | (() => unknown)) =>
	errorCodeOf(
		Promise.resolve().then(() => (typeof p === "function" ? p() : p)),
		null,
	);

const cleanups: (() => void)[] = [];
afterEach(() => {
	for (const c of cleanups.splice(0)) c();
});

function setup(harness = "claude") {
	const rig = createServiceRig({
		service: { approvals: { probe: () => null, answerable: () => true } },
	});
	cleanups.push(rig.close);
	const agent = rig.seedAgent({
		harness,
		sessionId: "sess-1",
		cwd: "/repo",
		project: "repo",
		registered: true,
	});
	return {
		service: rig.service,
		agent,
		enroll: () => rig.enrollPasskey({ origin: ORIGIN }),
	};
}

function conn(agentId: string): { caller: Caller; close: () => void } {
	const ac = new AbortController();
	return {
		caller: {
			principal: { kind: "agent", agentId },
			closed: ac.signal,
			emit() {},
		},
		close: () => ac.abort(),
	};
}

const QUESTIONS = {
	questions: [
		{
			question: "Which fruits?",
			header: "Fruits",
			multiSelect: true,
			options: [{ label: "Apple" }, { label: "Pear" }],
		},
		{
			question: "What size?",
			header: "Size",
			multiSelect: false,
			options: [{ label: "Small" }, { label: "Large" }],
		},
	],
};
const askReq = (
	tool: string,
	input: Record<string, unknown>,
): ApprovalRequest => ({
	sessionId: "sess-1",
	promptId: "turn-1",
	tool,
	input,
	suggestions: [],
	cwd: "/repo",
	transcriptPath: null,
});

function hookAsk(
	service: PulsarService,
	agentId: string,
	req: ApprovalRequest,
) {
	const h = conn(agentId);
	return {
		...h,
		decision: service.approvals.request(h.caller, req),
		id: service.approvals.pendingFor(agentId).at(-1)?.requestId ?? "",
	};
}
async function decide(
	service: PulsarService,
	auth: SoftAuthenticator,
	id: string,
	decision: "answer" | "allow-session",
	a?: InteractionAnswer,
) {
	const opts = (await service.approvals.options(
		user,
		rp,
		id,
		decision,
		a ? { answer: a } : undefined,
	)) as { options: { challenge: string } };
	return service.approvals.decide(user, rp, id, {
		decision,
		...(a ? { answer: a } : {}),
		assertion: auth.assert(opts.options),
	});
}

describe("interactions & redaction", () => {
	test("AskUserQuestion, tampered sig, keep-planning & disconnect", async () => {
		const strict = cleanPrompt({
			kind: "question",
			questions: [{ question: "Pick", options: ["A", "B"], allowOther: false }],
		})!;
		expect(() =>
			cleanAnswer({ kind: "question", answers: { Pick: ["C"] } }, strict),
		).toThrow();
		expect(
			cleanPrompt({
				kind: "question",
				questions: [{ question: "Same" }, { question: "Same" }],
			}),
		).toBeNull();

		const { service, agent, enroll } = setup();
		const auth = await enroll();
		const a = hookAsk(service, agent.id, askReq("AskUserQuestion", QUESTIONS));
		expect(service.registry.needsYou(agent.id)?.detail).toBe("Answer: Fruits");
		expect(
			await code(service.approvals.options(user, rp, a.id, "allow-once")),
		).toBe("bad_request");

		const signedFor: InteractionAnswer = {
			kind: "question",
			answers: { "Which fruits?": ["Pear"], "What size?": ["Large"] },
		};
		const opts = (await service.approvals.options(user, rp, a.id, "answer", {
			answer: signedFor,
		})) as { options: { challenge: string } };
		expect(
			await code(
				service.approvals.decide(user, rp, a.id, {
					decision: "answer",
					answer: {
						kind: "question",
						answers: { "Which fruits?": ["Pear"], "What size?": ["Small"] },
					},
					assertion: auth.assert(opts.options),
				}),
			),
		).not.toBeNull();
		expect((await decide(service, auth, a.id, "answer", signedFor)).won).toBe(
			true,
		);
		expect(await a.decision).toEqual({
			behavior: "allow",
			updatedInput: {
				...QUESTIONS,
				answers: { "Which fruits?": "Pear", "What size?": "Large" },
			},
		});

		const plan = hookAsk(
			service,
			agent.id,
			askReq("ExitPlanMode", { plan: "1. a" }),
		);
		const pr = await decide(service, auth, plan.id, "answer", {
			kind: "plan",
			choice: "keep-planning",
			feedback: "add a test",
		});
		expect(pr.approval.state).toBe("denied");
		expect(await plan.decision).toMatchObject({
			behavior: "deny",
			message: expect.stringContaining("add a test"),
		});

		const disc = hookAsk(
			service,
			agent.id,
			askReq("ExitPlanMode", { plan: "x" }),
		);
		disc.close();
		expect(await disc.decision).toBeNull();
		expect(service.approvals.get(disc.id)?.state).toBe("expired");
	});

	test("extension select, answeredLocally, allow-session, dup ref & secret redaction", async () => {
		const { service, agent, enroll } = setup("omp");
		const auth = await enroll();
		const c = conn(agent.id);
		const select: InteractionRequest = {
			ref: "r1",
			kind: "select",
			tool: "ui.select",
			input: {},
			sessionRules: null,
			timeoutMs: null,
			prompt: {
				kind: "select",
				title: "Deploy where?",
				options: [{ label: "staging" }, { label: "prod" }],
			},
		};
		const selP = service.approvals.ask(c.caller, select);
		await decide(
			service,
			auth,
			service.approvals.pendingFor(agent.id)[0]!.requestId,
			"answer",
			{ kind: "select", value: "staging" },
		);
		expect(await selP).toEqual({
			decision: "answer",
			answer: { kind: "select", value: "staging" },
			note: null,
		});

		const localP = service.approvals.ask(c.caller, { ...select, ref: "r2" });
		expect(service.approvals.answeredLocally(c.caller, "r2")).toBe(true);
		expect(await localP).toBeNull();

		const permP = service.approvals.ask(c.caller, {
			ref: "r3",
			kind: "permission",
			tool: "bash",
			input: { command: "rm -rf build" },
			prompt: null,
			sessionRules: ["bash: rm -rf build"],
			timeoutMs: null,
		});
		await decide(
			service,
			auth,
			service.approvals.pendingFor(agent.id)[0]!.requestId,
			"allow-session",
		);
		expect(await permP).toEqual({
			decision: "allow-session",
			answer: null,
			note: null,
		});

		void service.approvals.ask(c.caller, { ...select, ref: "dup" });
		expect(
			await code(() =>
				service.approvals.ask(c.caller, { ...select, ref: "dup" }),
			),
		).toBe("bad_request");

		const events: unknown[] = [];
		const off = service.events.on("approval", (e) => events.push(e));
		const formP = service.approvals.ask(c.caller, {
			ref: "form",
			kind: "question",
			tool: "ask",
			input: {},
			sessionRules: null,
			timeoutMs: null,
			prompt: {
				kind: "question",
				questions: [
					{
						id: "user",
						question: "User?",
						multiSelect: false,
						options: [],
						allowOther: true,
					},
					{
						id: "token",
						question: "Token?",
						multiSelect: false,
						options: [],
						allowOther: true,
						secret: true,
					},
				],
			},
		});
		const fId = service.approvals.pendingFor(agent.id).at(-1)!.requestId;
		const real = {
			kind: "question" as const,
			answers: { user: ["ada"], token: ["hunter2"] },
		};
		const fR = await decide(service, auth, fId, "answer", real);
		off();
		const redacted = {
			kind: "question" as const,
			answers: { user: ["ada"], token: [SECRET] },
		};
		expect(fR.approval.answer).toEqual(redacted);
		expect(service.approvals.get(fId)?.answer).toEqual(redacted);
		for (const copy of [
			fR.approval,
			service.store.db.prepare("SELECT * FROM approvals WHERE id = ?").get(fId),
			service.store.db.prepare("SELECT * FROM audit").all(),
			events,
		])
			expect(JSON.stringify(copy)).not.toContain("hunter2");
		expect((await formP)?.answer).toEqual(real);
	});
});
