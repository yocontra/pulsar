import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import type { Identity } from "../src/http/identity.ts";
import type {
	Approval,
	DecideResponse,
	PasskeyRegisterResponse,
	SessionVerifyResponse,
} from "../src/http/wire.ts";
import type { HookDecision } from "../src/service/approvals.ts";
import type { Caller } from "../src/service/caller.ts";
import type { PulsarService } from "../src/service/index.ts";
import type { Store } from "../src/store.ts";
import { createHttpRig, DEFAULT_OWNER as OWNER } from "./http-harness.ts";
import { SoftAuthenticator } from "./webauthn.ts";

const MAC: Identity = {
		login: OWNER,
		node: "macbook",
		nodeId: "nMAC",
		displayName: "Ada Lovelace",
		os: "macOS",
	},
	PHONE: Identity = { ...MAC, node: "iphone", nodeId: "nPHONE", os: "iOS" };
let current: Identity = MAC,
	rig: Awaited<ReturnType<typeof createHttpRig>>,
	store: Store,
	service: PulsarService,
	origin: string,
	agentId: string,
	token = "",
	sessionId = "",
	turn = 0;

type Err = { error: { code: string; message: string } };
const api = <T = Record<string, unknown>>(
	as: Identity,
	method: string,
	path: string,
	body?: unknown,
	bearer?: string,
) => {
	current = as;
	return rig.json<T>(path, {
		method,
		headers: {
			Connection: "close",
			Origin: rig.origin,
			...(bearer ? { Authorization: `Bearer ${bearer}` } : {}),
		},
		...(body !== undefined ? { body: JSON.stringify(body) } : {}),
	});
};

function ask(command: string, rules = false) {
	const ac = new AbortController(),
		caller: Caller = {
			principal: { kind: "agent", agentId },
			closed: ac.signal,
			emit() {},
		},
		decision = service.approvals.request(caller, {
			sessionId: "web-1",
			promptId: `turn-${++turn}`,
			tool: "Bash",
			input: { command },
			cwd: "/repo",
			transcriptPath: null,
			suggestions: rules
				? [
						{
							type: "addRules",
							rules: [{ toolName: "Bash", ruleContent: "git init *" }],
							behavior: "allow",
							destination: "localSettings",
						},
					]
				: [],
		}),
		a = service.approvals.pendingFor(agentId).at(-1)!;
	return {
		a,
		path: `/approvals/${encodeURIComponent(a.requestId)}`,
		decision,
		close: () => ac.abort(),
	};
}

async function registerSession(label: string) {
	const key = new SoftAuthenticator({ origin: rig.origin, rpId: "localhost" }),
		o = await api<{ options: unknown }>(
			MAC,
			"POST",
			"/passkeys/register/options",
			{ label },
		),
		r = await api<PasskeyRegisterResponse>(
			MAC,
			"POST",
			"/passkeys/register/verify",
			{ response: key.register(o.body.options as never) },
		);
	expect(r.status).toBe(200);
	return r.body;
}

beforeAll(async () => {
	rig = await createHttpRig({
		db: ":memory:",
		service: { approvals: { probe: () => null, answerable: () => true } },
		identity: { identify: async () => current },
	});
	store = rig.store;
	service = rig.service;
	origin = rig.origin;
	agentId = rig.seedAgent({
		harness: "claude",
		sessionId: "web-1",
		cwd: "/repo",
		project: "repo",
		registered: true,
	}).id;
	const r = await registerSession("Mac");
	token = r.token;
	sessionId = r.session.id;
});
afterAll(() => rig.close());

describe("passkey session approvals", () => {
	test("inputHash binding, allow-session rules, device/auth checks, revocation & confirm cards", async () => {
		const p = ask("echo once"),
			d = await api<DecideResponse>(
				MAC,
				"POST",
				`${p.path}/decide`,
				{ decision: "allow-once", inputHash: p.a.inputHash },
				token,
			);
		expect([d.status, d.body.won]).toEqual([200, true]);
		expect(d.body.approval.outcome).toMatch(/passkey session on Mac/);
		expect((await p.decision) as HookDecision).toEqual({ behavior: "allow" });
		const row = store.db
			.prepare(
				"SELECT detail FROM audit WHERE op = 'approval.decide' AND target = ? ORDER BY at DESC LIMIT 1",
			)
			.get(p.a.requestId) as { detail: string };
		expect(row.detail).toContain(`session:${sessionId}`);

		const pHash = ask("rm -rf build");
		expect([
			(
				await api<Err>(
					MAC,
					"POST",
					`${pHash.path}/decide`,
					{ decision: "allow-once", inputHash: "0".repeat(64) },
					token,
				)
			).body.error.code,
			(
				await api<Err>(
					MAC,
					"POST",
					`${pHash.path}/decide`,
					{ decision: "deny" },
					token,
				)
			).status,
			(await api<Approval>(MAC, "GET", pHash.path)).body.state,
		]).toEqual(["bad_assertion", 403, "pending"]);
		pHash.close();
		await pHash.decision;

		const pRules = ask("git init -q", true);
		expect([
			pRules.a.sessionRules,
			(
				await api<Err>(
					MAC,
					"POST",
					`${pRules.path}/decide`,
					{
						decision: "allow-session",
						inputHash: pRules.a.inputHash,
						sessionRules: ["Bash(*)"],
					},
					token,
				)
			).status,
			(
				await api<DecideResponse>(
					MAC,
					"POST",
					`${pRules.path}/decide`,
					{
						decision: "allow-session",
						inputHash: pRules.a.inputHash,
						sessionRules: pRules.a.sessionRules,
					},
					token,
				)
			).body.won,
		]).toEqual([["Bash(git init *)"], 403, true]);
		await pRules.decision;

		const pAuth = ask("echo nobody"),
			authBody = {
				decision: "allow-once" as const,
				inputHash: pAuth.a.inputHash,
			};
		for (const [who, tok] of [
			[MAC, undefined],
			[PHONE, token],
		] as const) {
			const res = await api<Err>(
				who,
				"POST",
				`${pAuth.path}/decide`,
				authBody,
				tok,
			);
			expect([res.status, res.body.error.code]).toEqual([
				401,
				"session_required",
			]);
		}
		pAuth.close();
		await pAuth.decision;

		const pRev = ask("echo revoked");
		expect([
			(await api(MAC, "POST", `/sessions/${sessionId}/revoke`, {}, token))
				.status,
			(
				await api<Err>(
					MAC,
					"POST",
					`${pRev.path}/decide`,
					{ decision: "allow-once", inputHash: pRev.a.inputHash },
					token,
				)
			).body.error.code,
		]).toEqual([200, "session_required"]);
		pRev.close();
		await pRev.decision;

		const fresh = (await registerSession("Mac presence")).token,
			ac = new AbortController(),
			confirmed = service.presence.confirm(
				{
					principal: { kind: "agent", agentId },
					closed: ac.signal,
					emit() {},
				},
				{ op: "pool.forget", text: "forget ci", target: "ci" },
			);
		confirmed.catch(() => {});
		const card = service.approvals.pendingFor(agentId).at(-1)!;
		expect(
			(
				await api<DecideResponse>(
					MAC,
					"POST",
					`/approvals/${encodeURIComponent(card.requestId)}/decide`,
					{
						decision: "answer",
						answer: { kind: "confirm", confirmed: true },
						inputHash: card.inputHash,
					},
					fresh,
				)
			).body.won,
		).toBe(true);
		expect((await confirmed).method).toBe("passkey session");
	});

	test("device naming: synced passkey on Mac, Touch ID & legacy fallback", async () => {
		const synced = new SoftAuthenticator({ origin, rpId: "localhost" }),
			rp = { rpId: "localhost", origins: [origin] };
		await service.approvals.passkeys.verifyRegistration(
			OWNER,
			rp,
			synced.register(
				await service.approvals.passkeys.registrationOptions(OWNER, rp, {
					label: "iPhone",
				}),
			),
		);
		const o = await api<{ requestId: string; options: never }>(
				MAC,
				"POST",
				"/session/options",
				{ device: "Mac" },
			),
			s = await api<SessionVerifyResponse>(MAC, "POST", "/session/verify", {
				requestId: o.body.requestId,
				assertion: synced.assert(o.body.options),
			});
		expect([s.body.session.device, s.body.session.node]).toEqual([
			"Mac",
			"macbook",
		]);

		const p1 = ask("echo synced"),
			d1 = await api<DecideResponse>(
				MAC,
				"POST",
				`${p1.path}/decide`,
				{ decision: "allow-once", inputHash: p1.a.inputHash },
				s.body.token,
			);
		expect(d1.body.approval.outcome).toMatch(
			/^Allowed once by Ada Lovelace · passkey session on Mac \(macbook\) · \d\d:\d\d$/,
		);
		expect(d1.body.approval.outcome).not.toContain("iPhone");
		await p1.decision;

		const p2 = ask("echo signed"),
			opt2 = await api<{ options: never }>(MAC, "POST", `${p2.path}/options`, {
				decision: "allow-once",
			}),
			d2 = await api<DecideResponse>(MAC, "POST", `${p2.path}/decide`, {
				decision: "allow-once",
				assertion: synced.assert(opt2.body.options),
			});
		expect(d2.body.approval.outcome).toMatch(
			/^Allowed once by Ada Lovelace · Touch ID on Mac \(macbook\) · \d\d:\d\d$/,
		);
		await p2.decision;

		const id = d1.body.approval.requestId;
		store.db
			.prepare(
				"UPDATE approvals SET decided_on = NULL, decided_device = ?, decided_method = ? WHERE id = ?",
			)
			.run("iPhone", "Face ID", id);
		expect(service.approvals.get(id)?.outcome).toMatch(
			/^Allowed once by Ada Lovelace · passkey · \d\d:\d\d$/,
		);
	});
});
