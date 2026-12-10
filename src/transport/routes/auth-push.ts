import type { Context } from "hono";
import { RpcError } from "../../rpc.ts";
import { principalLabel, requesterOf } from "../../service/caller.ts";
import {
	ApprovalOptionsBody,
	DecideBody,
	type Env,
	type HttpRouteContext,
	jsonBody,
	PushSettingsBody,
	PushSubscribeBody,
	PushUnsubscribeBody,
	parse,
	RegisterOptionsBody,
	RegisterVerifyBody,
	requireSession,
	SessionOptionsBody,
	SessionVerifyBody,
	who,
} from "../http-schemas.ts";

export function registerAuthPushRoutes(ctx: HttpRouteContext) {
	const { api, service, relyingParty, sessionDevice, auditSessionStart } = ctx;
	const approvals = service.approvals;
	api.post("/session/options", async (c) => {
		const body = parse(SessionOptionsBody, await jsonBody(c));
		return c.json(
			await service.userSessions.options(
				who(c).login,
				relyingParty(),
				body.device,
				who(c).nodeId,
			),
		);
	});
	api.post("/session/verify", async (c) => {
		const body = parse(SessionVerifyBody, await jsonBody(c));
		const me = who(c);
		const r = await service.userSessions.verify(
			me.login,
			relyingParty(),
			body,
			sessionDevice(me),
		);
		auditSessionStart(me, r.session, r.session.device);
		return c.json(r);
	});
	api.get("/sessions", (c) =>
		c.json({ sessions: service.userSessions.list(who(c).login) }),
	);
	api.post("/sessions/:id/revoke", (c) => {
		const me = who(c);
		// Signing out any browser, this one included, takes a passkey session.
		requireSession(c);
		const ok = service.userSessions.revoke(me.login, c.req.param("id"));
		service.store.audit({
			principal: principalLabel(me),
			op: "session.revoke",
			target: c.req.param("id"),
			detail: null,
			ok,
		});
		if (!ok) throw new RpcError("not_found", "no such session");
		return c.json({ ok: true });
	});
	const auditRegisterFailure = (c: Context<Env>, e: unknown) =>
		approvals.audit(
			who(c),
			"passkeys.register",
			null,
			{ error: (e as Error).message },
			false,
		);
	api.get("/approvals/:id", (c) => {
		service.authorize(who(c), "attention");
		const a = approvals.get(c.req.param("id"));
		if (!a) throw new RpcError("not_found", "no such approval");
		return c.json(a);
	});
	api.post("/approvals/:id/options", async (c) => {
		const body = parse(ApprovalOptionsBody, await jsonBody(c));
		return c.json(
			await approvals.options(
				who(c),
				relyingParty(),
				c.req.param("id"),
				body.decision,
				{ note: body.note ?? null, answer: body.answer },
			),
		);
	});
	api.post("/approvals/:id/decide", async (c) => {
		const body = parse(DecideBody, await jsonBody(c));
		return c.json(
			await approvals.decide(who(c), relyingParty(), c.req.param("id"), {
				decision: body.decision,
				...(body.note !== undefined ? { note: body.note } : {}),
				...(body.answer !== undefined ? { answer: body.answer } : {}),
				assertion: body.assertion,
				...(body.assertion === undefined
					? {
							session: c.get("session"),
							inputHash: body.inputHash,
							sessionRules: body.sessionRules,
						}
					: {}),
			}),
		);
	});
	api.post("/passkeys/register/options", async (c) => {
		service.authorize(who(c), "passkeys.register");
		const body = parse(RegisterOptionsBody, await jsonBody(c));
		try {
			// Any device of the operator's (a known Tailscale identity, checked
			// above) may register: the passkey's user verification is the proof.
			const options = await approvals.passkeys.registrationOptions(
				who(c).login,
				relyingParty(),
				{ label: body.label, requester: requesterOf(who(c)) },
			);
			return c.json({ options });
		} catch (e) {
			auditRegisterFailure(c, e);
			throw e;
		}
	});
	api.post("/passkeys/register/verify", async (c) => {
		service.authorize(who(c), "passkeys.register");
		const body = parse(RegisterVerifyBody, await jsonBody(c));
		try {
			const info = await approvals.passkeys.verifyRegistration(
				who(c).login,
				relyingParty(),
				body.response,
			);
			approvals.passkeyAdded(who(c), info);
			// Registering took Face ID / Touch ID: that proves presence, so
			// the browser is proven at once (no second prompt).
			const me = who(c);
			const r = service.userSessions.issue(
				me.login,
				info.label,
				sessionDevice(me),
			);
			auditSessionStart(me, r.session, `${r.session.device} · registered`);
			return c.json({ ...info, ...r });
		} catch (e) {
			auditRegisterFailure(c, e);
			throw e;
		}
	});
	// Web Push: this node's VAPID key and the browser's subscription.
	api.get("/push/key", async (c) =>
		c.json({ publicKey: await service.push.publicKey(who(c)) }),
	);
	api.post("/push/subscribe", async (c) => {
		const body = parse(PushSubscribeBody, await jsonBody(c));
		// Subscribing takes a passkey session (it is then never evicted by others).
		requireSession(c);
		service.push.subscribe(who(c), body, { passkeySession: true });
		return c.json({ ok: true });
	});
	api.post("/push/unsubscribe", async (c) => {
		// Turning notifications off (also the security-notice channel) takes a passkey session.
		requireSession(c);
		const body = parse(PushUnsubscribeBody, await jsonBody(c));
		service.push.unsubscribe(who(c), body.endpoint);
		return c.json({ ok: true });
	});
	// The agent a finish/fail notification was about (its payload has a token).
	api.get("/push/turns/:ref", (c) =>
		c.json(service.push.turnAgent(who(c), c.req.param("ref"))),
	);
	// Finish/fail settings of this browser's subscription (read, or change).
	api.post("/push/settings", async (c) => {
		const body = parse(PushSettingsBody, await jsonBody(c));
		return c.json(service.push.settings(who(c), body));
	});
	api.get("/passkeys", (c) =>
		c.json({ items: approvals.listPasskeys(who(c)) }),
	);
	api.post("/passkeys/:id/remove", (c) => {
		if (!approvals.removePasskey(who(c), c.req.param("id")))
			throw new RpcError("not_found", "no such passkey");
		return c.json({ ok: true });
	});
}
