import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import type {
	Approval,
	AttentionList,
	DecideResponse,
	Hello,
} from "../src/http/wire.ts";
import type { HookDecision } from "../src/service/approvals.ts";
import type { Caller } from "../src/service/caller.ts";
import { until } from "./helpers.ts";
import { createHttpRig, DEFAULT_OWNER as OWNER } from "./http-harness.ts";
import type { SoftAuthenticator } from "./webauthn.ts";

let rig: Awaited<ReturnType<typeof createHttpRig>>;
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
		headers: { ...(headers ?? { "X-Pulsar": "1" }), Origin: rig.origin },
	});

function ask(
	tool: "Bash" | "AskUserQuestion",
	input: Record<string, unknown>,
	promptId = "turn-1",
) {
	const ac = new AbortController();
	const caller: Caller = {
		principal: { kind: "agent", agentId },
		closed: ac.signal,
		emit() {},
	};
	const decision = rig.service.approvals.request(caller, {
		sessionId: "web-1",
		promptId,
		tool,
		input,
		suggestions: [],
		cwd: "/repo",
		transcriptPath: null,
	});
	return {
		id: rig.service.approvals.pendingFor(agentId).at(-1)!.requestId,
		decision,
		close: () => ac.abort(),
	};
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

	test("hello, signed approval & AskUserQuestion", async () => {
		expect((await api<Hello>("GET", "/hello")).body.features).toContain(
			"approvals",
		);
		expect(rig.http.relyingParty().rpId).toBe("localhost");
		auth = await rig.enrollPasskey({ label: "iPhone" });

		const sse = await rig.openSse();
		const p = ask("Bash", { command: "echo hi" });
		await until(() => sse.events.some((e) => e.event === "approval"), 1000);
		expect(
			(await api<AttentionList>("GET", "/attention")).body.items[0]?.approval
				?.requestId,
		).toBe(p.id);
		expect(
			(await api<Approval>("GET", `/approvals/${encodeURIComponent(p.id)}`))
				.body.input,
		).toEqual({
			command: "echo hi",
		});
		const o = await api<{ options: { challenge: string } }>(
			"POST",
			`/approvals/${encodeURIComponent(p.id)}/options`,
			{ decision: "allow-once" },
		);
		const d = await api<DecideResponse>(
			"POST",
			`/approvals/${encodeURIComponent(p.id)}/decide`,
			{
				decision: "allow-once",
				assertion: auth.assert(o.body.options),
			},
		);
		expect([d.status, d.body.won, await p.decision]).toEqual([
			200,
			true,
			{ behavior: "allow" } as HookDecision,
		]);
		expect(d.body.approval.outcome).toMatch(/^Allowed once by me@example.com/);
		await sse.close();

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
		const q = ask("AskUserQuestion", input, "turn-q");
		const qp = `/approvals/${encodeURIComponent(q.id)}`;
		const answer = { kind: "question", answers: { "Which db?": ["SQLite"] } };
		const qo = await api<{ options: { challenge: string } }>(
			"POST",
			`${qp}/options`,
			{
				decision: "answer",
				answer,
			},
		);
		const qd = await api<{ won: boolean; approval: { outcome: string } }>(
			"POST",
			`${qp}/decide`,
			{
				decision: "answer",
				answer,
				assertion: auth.assert(qo.body.options),
			},
		);
		expect([qd.status, await q.decision]).toEqual([
			200,
			{
				behavior: "allow",
				updatedInput: { ...input, answers: { "Which db?": "SQLite" } },
			},
		]);
		expect(qd.body.approval.outcome).toMatch(/^Answered: SQLite by /);
	});

	test("refusals: missing header, bad assertion, decided prompt & invalid schema", async () => {
		const p = ask("Bash", { command: "rm -rf build" });
		const path = `/approvals/${encodeURIComponent(p.id)}`;
		expect(
			(
				await rig.rawFetch(`/api/v1${path}/options`, {
					method: "POST",
					headers: { "Content-Type": "application/json", Origin: rig.origin },
					body: JSON.stringify({ decision: "deny" }),
				})
			).status,
		).toBe(403);
		expect(
			(
				await api("POST", `${path}/decide`, {
					decision: "deny",
					assertion: { id: "x", response: {} },
				})
			).status,
		).toBe(403);
		p.close();
		await p.decision;
		expect([
			(await api("POST", `${path}/options`, { decision: "deny" })).status,
			(
				await api("POST", `${path}/decide`, {
					decision: "maybe",
					assertion: {},
				})
			).status,
		]).toEqual([409, 400]);
	});
});
