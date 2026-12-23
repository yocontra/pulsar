import {
	DesktopNotReady,
	desktopRevision,
	desktopState,
	openDesktop,
	stopDesktop,
	watchDesktop,
} from "../../desktop/desktop.ts";
import { fail } from "../../rpc.ts";
import {
	type HttpRouteContext,
	jsonBody,
	parse,
	SessionVerifyBody,
	who,
} from "../http-schemas.ts";

export function registerDesktop(
	{ api, service, relyingParty }: HttpRouteContext,
	origin: () => string,
	host = {
		desktopRevision,
		desktopState,
		openDesktop,
		stopDesktop,
		watchDesktop,
	},
) {
	const audit = (principal: string, op: string, ok: boolean) =>
		service.store.audit({
			principal,
			op: `desktop.${op}`,
			target: new URL(origin()).hostname,
			detail: null,
			ok,
		});
	api.use("/desktop/*", async (c, next) => {
		c.header("Cache-Control", "no-store");
		const u = new URL(origin());
		if (
			c.get("teamIdentity") ||
			u.protocol !== "https:" ||
			c.req.header("sec-fetch-site") !== "same-origin" ||
			(c.req.method === "POST" && c.req.header("origin") !== u.origin)
		)
			fail("forbidden", "Use this Mac’s Pulsar app.");
		await next();
	});
	api.get("/desktop/machines", (c) => {
		const pool = service.registry.pool;
		return c.json(
			(pool?.machines() ?? []).flatMap((m) => {
				const url = pool?.personalOrigin?.(m.machineId);
				return url
					? [
							{
								id: m.machineId,
								name: m.name,
								url: `${url}/#/settings/machines`,
							},
						]
					: [];
			}),
		);
	});
	api.get("/desktop/status", async (c) =>
		c.json(await host.desktopState(who(c).nodeId)),
	);
	api.post("/desktop/stop", async (c) => {
		const ok = await host.stopDesktop().then(
			() => true,
			() => false,
		);
		audit(who(c).nodeId, "stop", ok);
		if (!ok)
			fail(
				"unavailable",
				"Check TailRemote on the Mac. Stop could not be confirmed.",
			);
		return c.json({ ok });
	});
	api.post("/desktop/options", async (c) => {
		const me = who(c);
		const revision = await host.desktopRevision(me.nodeId);
		if (!revision) fail("forbidden", "Device not selected.");
		const audience =
			c.req.query("audience") === "tailnet" ? "tailnet" : "private";
		const requestId = `${Date.now()}.${audience}.${crypto.randomUUID()}`;
		const options = await service.passkeys.sessionOptions(
			me.login,
			relyingParty(),
			JSON.stringify(["desktop", revision, me.nodeId, requestId]),
			`node:${me.nodeId}`,
		);
		return c.json({ requestId, options });
	});
	api.post("/desktop/open", async (c) => {
		const me = who(c);
		let ok = false;
		let tailnet = false;
		try {
			const revision = await host.desktopRevision(me.nodeId);
			const { requestId, assertion } = parse(
				SessionVerifyBody,
				await jsonBody(c),
			);
			tailnet = requestId.split(".")[1] === "tailnet";
			const age = Date.now() - Number(requestId.split(".")[0]);
			if (!revision || !Number.isFinite(age) || age < 0 || age > 60000)
				fail("forbidden", "Prove again on the selected device.");
			await service.passkeys.verifySession(
				me.login,
				relyingParty(),
				JSON.stringify(["desktop", revision, me.nodeId, requestId]),
				assertion,
			);
			const url = await host
				.openDesktop(me.nodeId, revision, tailnet)
				.catch((error) =>
					fail(
						"unavailable",
						error instanceof DesktopNotReady
							? error.message
							: "Check TailRemote permissions and Tailscale on the Mac.",
					),
				);
			ok = true;
			return c.json({ url });
		} finally {
			audit(me.nodeId, tailnet ? "open.tailnet" : "open", ok);
		}
	});
	const timer = host.watchDesktop(() => audit("host", "safety-stop", true));
	return async () => {
		clearInterval(timer);
		await host.stopDesktop();
	};
}
