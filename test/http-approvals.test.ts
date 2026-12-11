import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import type {
	Approval,
	AttentionList,
	DecideResponse,
	Hello,
} from "../src/http/wire.ts";
import type { HookDecision } from "../src/service/approvals.ts";
import type { Caller } from "../src/service/caller.ts";
import type { PulsarService } from "../src/service/index.ts";
import type { HttpTransport } from "../src/transport/http.ts";
import { until } from "./helpers.ts";
import { createHttpRig, DEFAULT_OWNER as OWNER } from "./http-harness.ts";
import type { SoftAuthenticator } from "./webauthn.ts";

let rig: Awaited<ReturnType<typeof createHttpRig>>;
let service: PulsarService;
let http: HttpTransport;
let agentId: string;

const api = <T = Record<string, unknown>>(
	method: string,
	path: string,
	body?: unknown,
	headers?: Record<string, string>,
) =>
	rig.json<T>(path, {
		method,
		...(body !== undefined ? { body: JSON.stringify(body) } : {}),
		headers: {
			...(headers ?? { "X-Pulsar": "1" }),
			Origin: rig.origin,
		},
	});

function ask(command: string) {
	const ac = new AbortController();
	const caller: Caller = {
		principal: { kind: "agent", agentId },
		closed: ac.signal,
		emit() {},
	};
	const decision = service.approvals.request(caller, {
		sessionId: "web-1",
		promptId: "turn-1",
		tool: "Bash",
		input: { command },
		suggestions: [],
		cwd: "/repo",
		transcriptPath: null,
	});
	const id = service.approvals.pendingFor(agentId).at(-1)!.requestId;
	return { id, decision, close: () => ac.abort() };
}

beforeAll(async () => {
	rig = await createHttpRig({
		db: ":memory:",
		service: { approvals: { probe: () => null, answerable: () => true } },
		node: "phone",
		identity: {
			identify: async () => ({
				login: OWNER,
				node: "phone",
				nodeId: "dev",
				os: "iOS",
			}),
		},
		http: { hub: { coalesceMs: 40 } },
	});
	service = rig.service;
	http = rig.http;
	agentId = rig.seedAgent({
		harness: "claude",
		sessionId: "web-1",
		cwd: "/repo",
		project: "repo",
		registered: true,
	}).id;
});

afterAll(() => rig.close());

describe("approvals over HTTP", () => {
	let auth: SoftAuthenticator;

	test("hello lists the approvals feature; the RP is localhost in development", async () => {
		const r = await api<Hello>("GET", "/hello");
		expect(r.body.features).toContain("approvals");
		expect(http.relyingParty().rpId).toBe("localhost");
	});

	test("registering needs no code; it's audited, announced and listed; the operator can remove one", async () => {
		const s = await rig.openSse();
		// A spare key, removed again below.
		const spare = await rig.enrollPasskey({ label: "Old phone" });
		await until(() =>
			s.events.some((e) =>
				JSON.stringify(e).includes("New passkey 'Old phone' added on studio"),
			),
		);
		const list = await api<{ items: { id: string; label: string }[] }>(
			"GET",
			"/passkeys",
		);
		expect(list.body.items.map((p) => p.label)).toEqual(["Old phone"]);
		const removePath = `/passkeys/${encodeURIComponent(list.body.items[0]!.id)}/remove`;
		// Without a passkey session (Face ID / Touch ID), removal is refused.
		const unverified = await api<{ error: { code: string } }>(
			"POST",
			removePath,
			{},
		);
		expect(unverified.status).toBe(401);
		expect(unverified.body.error.code).toBe("session_required");
		const { token } = await rig.startSession({
			key: spare,
			label: "Old phone",
		});
		const rm = await api(
			"POST",
			removePath,
			{},
			{
				"X-Pulsar": "1",
				Authorization: `Bearer ${token}`,
			},
		);
		expect(rm.status).toBe(200);
		await until(() =>
			s.events.some((e) =>
				JSON.stringify(e).includes("Passkey 'Old phone' removed on studio"),
			),
		);
		await s.close();

		auth = await rig.enrollPasskey({ label: "iPhone" });
		// No code for a second device either: the operator's identity and the
		// passkey's user verification are the proof.
		const again = await api("POST", "/passkeys/register/options", {
			label: "Mac",
		});
		expect(again.status).toBe(200);
	});

	test("a prompt reaches attention and SSE at once; a signed decision releases the hook", async () => {
		const s = await rig.openSse();
		const p = ask("echo hi");
		await until(() => s.events.some((e) => e.event === "approval"), 1000);
		const att = await api<AttentionList>("GET", "/attention");
		expect(att.body.items[0]?.approval?.requestId).toBe(p.id);
		const got = await api<Approval>(
			"GET",
			`/approvals/${encodeURIComponent(p.id)}`,
		);
		expect(got.body.input).toEqual({ command: "echo hi" });

		const o = await api<{ options: { challenge: string } }>(
			"POST",
			`/approvals/${encodeURIComponent(p.id)}/options`,
			{ decision: "allow-once" },
		);
		expect(o.status).toBe(200);
		const d = await api<DecideResponse>(
			"POST",
			`/approvals/${encodeURIComponent(p.id)}/decide`,
			{ decision: "allow-once", assertion: auth.assert(o.body.options) },
		);
		expect(d.status).toBe(200);
		expect(d.body.won).toBe(true);
		expect(d.body.approval.outcome).toMatch(
			/^Allowed once by me@example.com · Face ID on iOS \(phone\)/,
		);
		expect((await p.decision) as HookDecision).toEqual({ behavior: "allow" });
		await until(
			() => s.events.filter((e) => e.event === "approval").length >= 2,
			1000,
		);
		await s.close();
	});

	test("refusals: no header, a bad assertion, a decided prompt", async () => {
		const p = ask("rm -rf build");
		const path = `/approvals/${encodeURIComponent(p.id)}`;
		const noHeaderRes = await rig.rawFetch(`/api/v1${path}/options`, {
			method: "POST",
			headers: { "Content-Type": "application/json", Origin: rig.origin },
			body: JSON.stringify({ decision: "deny" }),
		});
		expect(noHeaderRes.status).toBe(403);
		const bad = await api<{ error: { code: string } }>(
			"POST",
			`${path}/decide`,
			{
				decision: "deny",
				assertion: { id: "x", response: {} },
			},
		);
		expect(bad.status).toBe(403);
		expect(bad.body.error.code).toBe("bad_assertion");
		p.close();
		await p.decision;
		const late = await api<{ error: { code: string } }>(
			"POST",
			`${path}/options`,
			{
				decision: "deny",
			},
		);
		expect(late.status).toBe(409);
		expect(late.body.error.code).toBe("decided");
		const strict = await api("POST", `${path}/decide`, {
			decision: "maybe",
			assertion: {},
		});
		expect(strict.status).toBe(400);
	});

	test("an AskUserQuestion is answered over HTTP with a signed answer", async () => {
		const ac = new AbortController();
		const caller: Caller = {
			principal: { kind: "agent", agentId },
			closed: ac.signal,
			emit() {},
		};
		const input = {
			questions: [
				{
					question: "Which db?",
					header: "DB",
					multiSelect: false,
					options: [{ label: "Postgres" }, { label: "SQLite" }],
				},
			],
		};
		const decision = service.approvals.request(caller, {
			sessionId: "web-1",
			promptId: "turn-q",
			tool: "AskUserQuestion",
			input,
			suggestions: [],
			cwd: "/repo",
			transcriptPath: null,
		});
		const id = service.approvals.pendingFor(agentId).at(-1)!.requestId;
		const path = `/approvals/${encodeURIComponent(id)}`;
		const got = await api<{ kind: string; prompt: { kind: string } }>(
			"GET",
			path,
		);
		expect(got.body.kind).toBe("question");
		expect(got.body.prompt.kind).toBe("question");
		const answer = { kind: "question", answers: { "Which db?": ["SQLite"] } };
		// An answer that isn't an option (free text is allowed) vs a malformed one.
		const malformed = await api("POST", `${path}/options`, {
			decision: "answer",
			answer: { kind: "question", answers: { "Which db?": ["a", "b"] } },
		});
		expect(malformed.status).toBe(400);
		const o = await api<{ options: { challenge: string } }>(
			"POST",
			`${path}/options`,
			{ decision: "answer", answer },
		);
		expect(o.status).toBe(200);
		const assertion = auth.assert(o.body.options);
		// The signature covers the answer: another answer with it is refused.
		const swapped = await api("POST", `${path}/decide`, {
			decision: "answer",
			answer: { kind: "question", answers: { "Which db?": ["Postgres"] } },
			assertion,
		});
		expect(swapped.status).toBe(403);
		const o2 = await api<{ options: { challenge: string } }>(
			"POST",
			`${path}/options`,
			{ decision: "answer", answer },
		);
		const d = await api<{ won: boolean; approval: { outcome: string } }>(
			"POST",
			`${path}/decide`,
			{ decision: "answer", answer, assertion: auth.assert(o2.body.options) },
		);
		expect(d.status).toBe(200);
		expect(d.body.won).toBe(true);
		expect(d.body.approval.outcome).toMatch(/^Answered: SQLite by /);
		expect(await decision).toEqual({
			behavior: "allow",
			updatedInput: { ...input, answers: { "Which db?": "SQLite" } },
		});
	});
});
