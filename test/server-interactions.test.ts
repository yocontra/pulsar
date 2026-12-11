import { afterEach, describe, expect, spyOn, test } from "bun:test";
import { appendFileSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
	codexPending,
	codexPendingIn,
	codexReadStats,
} from "../src/harnesses/codex-interactions.ts";
import { driverFor } from "../src/harnesses/index.ts";
import {
	formAnswer,
	formPrompt,
} from "../src/harnesses/opencode-interactions.ts";
import type {
	FoundSubagent,
	ServerPrompt,
	ServerReply,
} from "../src/harnesses/types.ts";
import { PulsarService } from "../src/service/index.ts";
import {
	SERVER_PROMPT_TIMEOUT_MS,
	ServerInteractions,
} from "../src/service/server-interactions.ts";
import { Store } from "../src/store.ts";
import type { Agent } from "../src/types.ts";
import { longestLoopBlock } from "./loop-probe.ts";
import { SoftAuthenticator } from "./webauthn.ts";

const ORIGIN = "http://localhost:4100",
	rp = { rpId: "localhost", origins: [ORIGIN] },
	user = {
		kind: "human" as const,
		login: "me@example.com",
		node: "phone",
		verified: true,
	},
	cleanups: (() => void)[] = [];
afterEach(() => {
	for (const c of cleanups.splice(0).reverse()) c();
});

const FORM = {
	id: "frm_1",
	sessionID: "ses_1",
	title: "Questions",
	metadata: { kind: "question" },
	fields: [
		{
			key: "q0",
			title: "Color",
			description: "Which color?",
			type: "string",
			options: [
				{ value: "red", label: "Red" },
				{ value: "green", label: "Green" },
			],
			custom: true,
		},
		{
			key: "q1",
			title: "Sizes",
			description: "Which sizes?",
			type: "multiselect",
			options: [
				{ value: "S", label: "S" },
				{ value: "M", label: "M" },
			],
			custom: false,
		},
	],
};

test("OpenCode forms map typed questions and answers", () => {
	const m = formPrompt(FORM)!;
	expect(m.prompt).toMatchObject({
		kind: "question",
		questions: [
			{ id: "q0", multiSelect: false, allowOther: true },
			{ id: "q1", multiSelect: true, allowOther: false },
		],
	});
	expect(formAnswer(FORM, m.values, { q0: ["Green"], q1: ["S", "M"] })).toEqual(
		{ q0: "green", q1: ["S", "M"] },
	);
});

function setup() {
	const store = new Store(":memory:"),
		service = new PulsarService({
			store,
			scan: false,
			machine: "studio",
			approvals: { probe: () => null, answerable: () => true },
		});
	cleanups.push(() => {
		service.stop();
		store.close();
	});
	const relay = new ServerInteractions({
		registry: service.registry,
		approvals: service.approvals,
		children: (h) => service.subagents.serverPromptChildren(h),
	});
	cleanups.push(() => relay.stop());
	return { service, relay };
}
async function enroll(service: PulsarService): Promise<SoftAuthenticator> {
	const auth = new SoftAuthenticator({ origin: ORIGIN, rpId: "localhost" }),
		o = await service.approvals.passkeys.registrationOptions(user.login, rp, {
			label: "iPhone",
		});
	await service.approvals.passkeys.verifyRegistration(
		user.login,
		rp,
		auth.register(o),
	);
	return auth;
}
function fakeServer(
	initial: ServerPrompt[],
	replyResult: () => Promise<boolean> = async () => true,
) {
	let pending = initial;
	const replies: [string, ServerReply][] = [];
	return {
		source: {
			intervalMs: 10,
			pending: async () => pending,
			reply: async (p: ServerPrompt, r: ServerReply) => {
				replies.push([p.key, r]);
				const ok = await replyResult();
				if (ok) pending = pending.filter((x) => x.key !== p.key);
				return ok;
			},
		},
		set: (p: ServerPrompt[]) => {
			pending = p;
		},
		replies,
	};
}
const PERM: ServerPrompt = {
		key: "per_1",
		sessionId: "ses_1",
		kind: "permission",
		tool: "shell",
		input: { action: "shell", resources: ["echo hi > a.txt"] },
		prompt: null,
		sessionRules: ["shell: echo *"],
	},
	agentId = (service: PulsarService) =>
		service.registry.agentId("opencode", "ses_1", null);

async function approve(
	service: PulsarService,
	auth: SoftAuthenticator,
	id: string,
	decision: "allow-once" | "allow-session" = "allow-once",
) {
	const o = await service.approvals.options(user, rp, id, decision),
		result = await service.approvals.decide(user, rp, id, {
			decision,
			assertion: auth.assert((o as { options: { challenge: string } }).options),
		});
	await new Promise((r) => setTimeout(r, 0));
	return result;
}

describe("server interactions", () => {
	test("Codex pickers auto-approve only an offered one-time grant", async () => {
		const { service, relay } = setup();
		const id = service.registry.agentId("codex", PERM.sessionId, null);
		const picker: ServerPrompt = {
			...PERM,
			kind: "select",
			tool: "exec",
			allowOnce: true,
			input: { command: "echo hello" },
			prompt: {
				kind: "select",
				title: "Choose",
				options: [{ label: "Allow once" }, { label: "Cancel turn" }],
			},
		};
		const s = fakeServer([picker]);
		await relay.poll("codex", s.source);
		service.approvals.setYolo(id, true, user);
		await new Promise((resolve) => setImmediate(resolve));
		service.guardrails.add({
			pattern: "git push",
			match: "prefix",
			action: "confirm",
		});
		s.set([
			{ ...picker, key: "next" },
			{ ...picker, key: "blocked", input: { command: "git push" } },
			{ ...picker, key: "manual", allowOnce: false },
		]);
		await relay.poll("codex", s.source);
		await new Promise((resolve) => setImmediate(resolve));
		expect(s.replies.map(([key, r]) => [key, r.decision])).toEqual([
			[picker.key, "allow-once"],
			["next", "allow-once"],
		]);
		expect(service.approvals.pendingFor(id)).toHaveLength(2);
	});
	test("similar native IDs stay independent across partial reads", async () => {
		const { service, relay } = setup();
		const prefix = "thread:a".repeat(16);
		const s = fakeServer(
			["a", "b"].map((suffix) => ({ ...PERM, key: prefix + suffix })),
		);
		await relay.poll("opencode", s.source);
		const pending = () => service.approvals.pendingFor(agentId(service));
		expect(new Set(pending().map((p) => p.requestId)).size).toBe(2);
		await relay.poll("opencode", {
			...s.source,
			pending: async (_, incomplete) => {
				incomplete?.(PERM.sessionId, "permission");
				return [];
			},
		});
		expect(pending()).toHaveLength(2);
		s.set([]);
		await relay.poll("opencode", s.source);
		expect(pending()).toHaveLength(0);
	});

	test("failed automatic delivery requires a human retry and never counts as confirmed", async () => {
		const { service, relay } = setup();
		const s = fakeServer([PERM], async () => false);
		await relay.poll("opencode", s.source);
		const id = agentId(service);
		const req = service.approvals.pendingFor(id)[0]!;
		expect(service.approvals.setYolo(id, true, user)).toMatchObject({
			approvedPending: 0,
			awaitingProvider: 1,
		});
		await new Promise((resolve) => setImmediate(resolve));
		expect(service.approvals.get(req.requestId)?.state).toBe(
			"provider-unconfirmed",
		);
		await relay.poll("opencode", s.source);
		expect(service.approvals.pendingFor(id)).toHaveLength(1);
		service.approvals.setYolo(id, true, user);
		expect(s.replies).toHaveLength(1);
		service.registry.markGone(service.registry.get(id)!);
		expect(service.approvals.isYolo(id)).toBe(false);
	});

	test("OpenCode shell resources respect guardrails before automatic approval", async () => {
		const { service, relay } = setup();
		const s = fakeServer([PERM]);
		await relay.poll("opencode", s.source);
		service.approvals.setYolo(agentId(service), true, user);
		await new Promise((resolve) => setImmediate(resolve));
		service.guardrails.add({
			pattern: "git push",
			match: "prefix",
			action: "confirm",
		});
		s.set([
			{ ...PERM, key: "second", input: { resources: ["pwd", "git push"] } },
		]);
		await relay.poll("opencode", s.source);
		expect(
			service.approvals.pendingFor(agentId(service))[0]?.guardrail?.action,
		).toBe("confirm");
		expect(s.replies).toHaveLength(1);
	});

	test("lifecycle: allow-session, stale replacement, answered-locally & reply failure auditing", async () => {
		const { service, relay } = setup(),
			auth = await enroll(service),
			s = fakeServer([PERM]);
		await relay.poll("opencode", s.source);
		await relay.poll("opencode", s.source);
		const aid = agentId(service),
			p1 = service.approvals.pendingFor(aid);
		expect([p1.length, p1[0]!.sessionRules]).toEqual([1, ["shell: echo *"]]);
		await approve(service, auth, p1[0]!.requestId, "allow-session");
		expect(s.replies).toEqual([
			["per_1", { decision: "allow-session", answer: null, note: null }],
		]);

		const p3 = { ...PERM, key: "per_3" },
			s3 = fakeServer([p3]);
		await relay.poll("opencode", s3.source);
		const stale = service.approvals.pendingFor(aid)[0]!,
			options = await service.approvals.options(
				user,
				rp,
				stale.requestId,
				"allow-once",
			),
			replacement = { ...p3, input: { action: "shell", resources: ["pwd"] } };
		s3.set([replacement]);
		await service.approvals.decide(user, rp, stale.requestId, {
			decision: "allow-once",
			assertion: auth.assert(
				(options as { options: { challenge: string } }).options,
			),
		});
		await new Promise((r) => setTimeout(r, 0));
		expect([s3.replies, service.approvals.get(stale.requestId)?.state]).toEqual(
			[[], "provider-unconfirmed"],
		);
		await relay.poll("opencode", s3.source);
		expect(service.approvals.pendingFor(aid)[0]!.input).toEqual(
			replacement.input,
		);

		const s4 = fakeServer([{ ...PERM, key: "per_4" }]);
		await relay.poll("opencode", s4.source);
		const id4 = service.approvals.pendingFor(aid)[0]!.requestId;
		s4.set([]);
		await relay.poll("opencode", s4.source);
		expect(service.approvals.get(id4)?.state).toBe("answered-locally");

		const failRig = setup(),
			failAuth = await enroll(failRig.service),
			notices: { kind: string; message: string }[] = [];
		cleanups.push(
			failRig.service.events.on("security", (n) => notices.push(n)),
		);
		await failRig.relay.poll(
			"opencode",
			fakeServer([PERM], async () => false).source,
		);
		const reqId = failRig.service.approvals.pendingFor(
			agentId(failRig.service),
		)[0]!.requestId;
		await approve(failRig.service, failAuth, reqId);
		expect(notices[0]).toMatchObject({
			kind: "reply-failed",
			message: expect.stringContaining(
				"was not confirmed by opencode on studio",
			),
		});
		expect([
			failRig.service.approvals.get(reqId)?.state,
			failRig.service.store.db
				.prepare("SELECT op, target, ok FROM audit WHERE op = ?")
				.all("interaction.reply-failed"),
			SERVER_PROMPT_TIMEOUT_MS > 60_000,
		]).toEqual([
			"provider-unconfirmed",
			[{ op: "interaction.reply-failed", target: "opencode:per_1", ok: 0 }],
			true,
		]);
	});
});

test("Codex read-only request_user_input & 50 MB incremental tail", async () => {
	const call = (id: string, args: unknown) =>
			JSON.stringify({
				type: "response_item",
				payload: {
					type: "function_call",
					name: "request_user_input",
					call_id: id,
					arguments: JSON.stringify(args),
				},
			}),
		output = (id: string) =>
			JSON.stringify({
				type: "response_item",
				payload: { type: "function_call_output", call_id: id, output: "{}" },
			}),
		QS = {
			questions: [
				{
					id: "env",
					header: "Env",
					question: "Deploy to?",
					isOther: true,
					options: [{ label: "staging" }, { label: "prod" }],
				},
			],
		};
	expect(
		codexPendingIn([call("c1", QS), output("c1"), call("c2", QS)].join("\n")),
	).toMatchObject([
		{
			key: "c2",
			kind: "question",
			readOnly: true,
			prompt: {
				kind: "question",
				questions: [{ id: "env", header: "Env", allowOther: true }],
			},
		},
	]);

	const dir = mkdtempSync(join(tmpdir(), "pulsar-codex-"));
	cleanups.push(() => rmSync(dir, { recursive: true, force: true }));
	const file = join(dir, "rollout-thr_big.jsonl"),
		chunk = Array.from({ length: 1000 }, (_, i) =>
			output(`o${i}`).replace('"{}"', JSON.stringify("x".repeat(1000))),
		).join("\n");
	writeFileSync(file, "");
	for (let n = 0; n < 50 * 1024 * 1024; n += chunk.length + 1)
		appendFileSync(file, `${chunk}\n`);
	appendFileSync(file, `${call("q1", QS)}\n`);
	const agents = [
			{ harness: "codex", sessionId: "thr_big", status: "idle" },
		] as never,
		rollout = async () => file,
		block = await longestLoopBlock(async () => {
			const before = codexReadStats.bytes;
			expect((await codexPending(agents, rollout)).map((p) => p.key)).toEqual([
				"q1",
			]);
			expect(codexReadStats.bytes - before).toBeLessThanOrEqual(256 * 1024);
			const read = codexReadStats.bytes;
			expect((await codexPending(agents, rollout)).map((p) => p.key)).toEqual([
				"q1",
			]);
			expect(codexReadStats.bytes).toBe(read);
			appendFileSync(file, `${output("q1")}\n`);
			expect(await codexPending(agents, rollout)).toEqual([]);
		});
	expect(block.cpuMs).toBeLessThan(25);

	const { service, relay } = setup();
	await enroll(service);
	const s = fakeServer(
		codexPendingIn(call("c9", QS)).map((p) => ({ ...p, sessionId: "thr_1" })),
	);
	await relay.poll("codex", s.source);
	const ap = service.approvals.pendingFor(
		service.registry.agentId("codex", "thr_1", null),
	)[0]!;
	expect(ap.readOnly).toBe(true);
	await expect(
		service.approvals.options(user, rp, ap.requestId, "answer", {
			answer: { kind: "question", answers: { env: ["prod"] } },
		}),
	).rejects.toThrow("screen");
	s.set([]);
	await relay.poll("codex", s.source);
	expect(service.approvals.get(ap.requestId)?.state).toBe("answered-locally");
});

test("opencode native approvals use canonical discovered child", async () => {
	const { service, relay } = setup(),
		auth = await enroll(service),
		parent = service.registry.upsert({
			harness: "opencode",
			sessionId: "fixture-root",
			pid: process.pid,
			cwd: null,
			project: null,
			branch: null,
			tags: [],
			meta: {},
			registered: false,
			status: "busy",
		}),
		childSessions = ["fixture-child-a", "fixture-child-b"],
		scan = spyOn(driverFor("opencode")!.subagents!, "list").mockResolvedValue(
			childSessions.map(
				(sessionId): FoundSubagent => ({
					key: sessionId,
					sessionId,
					name: sessionId,
					kind: "session",
					agentType: null,
					description: null,
					state: "running",
					startedAt: Date.now(),
					updatedAt: Date.now(),
					finishedAt: null,
					callId: null,
					parentKey: null,
					file: null,
				}),
			),
		);
	try {
		await service.subagents.refresh(parent.id);
		const [first, second] = childSessions.map((id) => `${parent.id}/sub:${id}`),
			seen = new Set<string>(),
			replies: string[] = [];
		let prompts = childSessions.map((sessionId) => ({ ...PERM, sessionId }));
		const source = {
			intervalMs: 10,
			pending: async (agents: Agent[]) => {
				for (const a of agents) if (a.sessionId) seen.add(a.sessionId);
				return prompts;
			},
			reply: async (prompt: ServerPrompt) => {
				replies.push(prompt.sessionId);
				prompts = prompts.filter((x) => x.sessionId !== prompt.sessionId);
				return true;
			},
		};
		await relay.poll("opencode", source);
		expect([
			seen,
			service.registry
				.needingYou()
				.map(({ id }) => id)
				.sort(),
			service.registry.get(
				service.registry.agentId("opencode", childSessions[0]!, null),
			),
		]).toEqual([
			new Set([parent.sessionId!, ...childSessions]),
			[first!, second!],
			undefined,
		]);
		await approve(
			service,
			auth,
			service.approvals.pendingFor(first!)[0]!.requestId,
		);
		await relay.poll("opencode", source);
		expect([
			replies,
			service.approvals.pendingFor(first!),
			service.approvals.pendingFor(second!).length,
		]).toEqual([[childSessions[0]!], [], 1]);
	} finally {
		scan.mockRestore();
	}
});
