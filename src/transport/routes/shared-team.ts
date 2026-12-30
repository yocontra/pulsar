import { type Context, Hono } from "hono";
import { z } from "zod";
import { ACTING_OPS } from "../../http/wire/acting.ts";
import type { AgentRow, Approval, AttentionItem } from "../../http/wire.ts";
import { fail } from "../../rpc.ts";
import { authorizeSharedRole } from "../../service/authorize.ts";
import { principalLabel } from "../../service/caller.ts";
import type { PulsarService, RelyingParty } from "../../service/index.ts";
import { LIMITS } from "../../service/limits.ts";
import { Views } from "../../service/views.ts";
import { sharedAddress } from "../../shared-address.ts";
import {
	DecideBody,
	decodeParam,
	type Env,
	jsonBody,
	jsonObject,
	parse,
	Q,
	requireSession,
	SendBody,
	who,
} from "../http-schemas.ts";

export function registerSharedTeamRoutes(opts: {
	api: Hono<Env>;
	service: PulsarService;
	sharingOwner: string;
	relyingParty: () => RelyingParty;
}) {
	const { api, service, sharingOwner, relyingParty } = opts;
	const svc = service.app;
	const team = new Hono<{ Bindings: { outer: Context<Env> } }>().basePath(
		"/api/v1",
	);
	team.onError((e) => {
		throw e;
	});
	team.notFound((c) =>
		c.json(
			{
				error: {
					code: "forbidden",
					message: "This operation requires the home operator.",
				},
			},
			403,
		),
	);
	api.use("*", async (c, next) =>
		c.get("teamApp") ? team.fetch(c.req.raw, { outer: c }) : next(),
	);

	const sharing = service.sharing;
	const requireTeam = (c: { env: { outer: Context<Env> } }) => {
		requireSession(c.env.outer);
		return who(c.env.outer);
	};
	const requireRole = (
		viewerLogin: string,
		agent: ReturnType<typeof homeSession>,
		op: string,
	) => {
		const role = sharing.roleFor(agent, sharingOwner, viewerLogin);
		if (!role) fail("not_found", "No such shared session");
		authorizeSharedRole(role, op);
		return role;
	};
	const homeSession = (id: string) => {
		const agent = service.registry.get(id);
		if (!agent) fail("not_found", "No local session with that ID");
		return agent;
	};
	sharing.homeOperator = sharingOwner;
	service.registry.localShared = (agent) =>
		sharing.visible(agent, sharingOwner)?.revision ?? 0;
	const sharedSession = (id: string, revision: number) => {
		const agent = service.registry.get(id);
		if (
			!agent ||
			agent.status === "gone" ||
			!sharing.visible(agent, sharingOwner, revision)
		)
			fail("not_found", "No such shared session");
		return agent;
	};
	const teamLive = () =>
		service.registry
			.live(true)
			.filter((a) => a.status !== "gone" && sharing.visible(a, sharingOwner));
	const teamRow = (a: ReturnType<typeof homeSession>): AgentRow => {
		const revision = sharing.visible(a, sharingOwner)!.revision;
		const id = sharedAddress(a.id, revision);
		const r = svc.views.row(a);
		return {
			id,
			address: `${r.machineId}/${id}`,
			machineId: r.machineId,
			machine: r.machine,
			name: r.name,
			harness: r.harness,
			project: r.project,
			model: r.model,
			status: r.status,
			state: r.status === "gone" ? "offline" : r.status,
			stateSince: r.stateSince,
			needsYou: null,
			createdAt: r.createdAt,
			lastSeen: r.lastSeen,
			inbound: r.inbound,
			reach: r.reach,
			registered: r.registered,
			wake: r.wake,
			hasTranscript: r.hasTranscript,
			canStop: r.canStop,
			pid: null,
			cwd: null,
			branch: null,
			sessionId: null,
			activity: null,
			tags: [],
			shared: true,
			sharedRevision: revision,
		};
	};
	const teamRows = () => teamLive().map(teamRow);
	const teamViews = new Views({
		registry: service.registry,
		store: service.store,
		machineId: () => service.machineId,
		scopedRows: teamRows,
	});
	const target = (address: string, prompt = false) => {
		const parts = address.split(":");
		if (
			parts[0] !== "shared" ||
			parts.length !== (prompt ? 4 : 3) ||
			!/^[1-9]\d*$/.test(parts[1]!)
		)
			fail("not_found", "No such shared session");
		const agent = sharedSession(decodeParam(parts[2]!), Number(parts[1]));
		return {
			agent,
			revision: Number(parts[1]),
			prompt: prompt ? decodeParam(parts[3]!) : "",
		};
	};
	const teamPrompt = (approval: Approval, revision: number): Approval => ({
		...approval,
		agentId: sharedAddress(approval.agentId, revision),
		requestId: sharedAddress(approval.agentId, revision, approval.requestId),
	});
	const getPrompt = (id: string) => {
		const t = target(id, true);
		const approval = service.approvals
			.recentFor(t.agent.id, 120000, t.agent)
			.find((p) => p.requestId === t.prompt);
		if (!approval) fail("not_found", "No such approval");
		return { ...t, approval };
	};

	const viewGet = (
		path: string,
		fn: (c: {
			req: { query(): Record<string, string>; param(k: string): string };
		}) => unknown,
	) => team.get(path, (c) => c.json(fn(c)));
	viewGet("/tree", (c) => teamViews.tree(parse(Q.tree, c.req.query())));
	viewGet("/tree/:id/children", (c) =>
		teamViews.children(c.req.param("id"), parse(Q.children, c.req.query())),
	);
	viewGet("/agents", (c) => teamViews.agents(parse(Q.agents, c.req.query())));
	viewGet("/recent", (c) =>
		teamViews.recent(parse(Q.recent, c.req.query()).limit),
	);
	viewGet("/facets", (c) => teamViews.facets(parse(Q.facets, c.req.query())));
	viewGet("/search", (c) => teamViews.search(parse(Q.search, c.req.query()).q));
	team.get("/agents/:id", (c) => {
		const id = c.req.param("id");
		if (id.startsWith("shared:")) return c.json(teamRow(target(id).agent));
		const agent = service.registry.get(id);
		if (
			!agent ||
			agent.status === "gone" ||
			!sharing.visible(agent, sharingOwner)
		)
			fail("not_found", "No such shared session");
		return c.json(teamRow(agent));
	});
	team.get("/attention", (c) => {
		const items: AttentionItem[] = [];
		const recentApprovals: Approval[] = [];
		if (c.env.outer.get("session"))
			for (const a of teamLive()) {
				const row = teamRow(a);
				for (const prompt of service.approvals.recentFor(a.id, 60000, a)) {
					const approval = teamPrompt(prompt, row.sharedRevision!);
					if (prompt.state === "pending")
						items.push({
							id: approval.requestId,
							kind: "approval",
							agent: row,
							title: prompt.tool,
							createdAt: prompt.createdAt,
							approval,
						});
					else recentApprovals.push(approval);
				}
			}
		return c.json({ items, total: items.length, recentApprovals });
	});
	team.get("/agents/:id/transcript", async (c) => {
		requireSession(c.env.outer);
		const user = who(c.env.outer);
		const id = c.req.param("id");
		const a = target(id).agent;
		requireRole(user.login, a, "transcript.read");
		const q = parse(Q.transcript, c.req.query());
		const page = await service.transcripts.page(a.id, q.cursor ?? null, user);
		target(id);
		return c.json(page);
	});
	team.post("/send", async (c) => {
		const user = requireTeam(c);
		const body = parse(SendBody, await jsonBody(c.env.outer));
		if (
			body.ids?.length !== 1 ||
			body.to ||
			body.resolveToken ||
			body.viaParent ||
			body.imageRefs ||
			body.forwardRefs
		)
			fail("forbidden", "Select one shared session");
		const t = target(body.ids[0]!);
		requireRole(user.login, t.agent, "send");
		const result = await svc.send(user, {
			...body,
			...(body.clientId && {
				clientId: JSON.stringify([body.ids[0], body.clientId]),
			}),
			ids: [t.agent.id],
		});
		target(body.ids[0]!);
		if (result.dryRun)
			return c.json({ ...result, preview: [teamRow(t.agent)] });
		return c.json({
			...result,
			receipts: result.receipts.map((r) => ({ ...r, agentId: body.ids![0] })),
		});
	});
	team.post("/agents/:id/stop", async (c) => {
		const user = requireTeam(c);
		const id = c.req.param("id");
		const a = target(id).agent;
		requireRole(user.login, a, "stop");
		return c.json({
			...(await service.stopAgent(user, a.id)),
			agentId: id,
		});
	});
	team.get("/approvals/:id", (c) => {
		const user = requireTeam(c);
		const t = getPrompt(c.req.param("id"));
		requireRole(user.login, t.agent, "approvals.read");
		return c.json(teamPrompt(t.approval, t.revision));
	});
	team.post("/approvals/:id/decide", async (c) => {
		const user = requireTeam(c);
		const session = c.env.outer.get("session");
		const body = parse(DecideBody, await jsonBody(c.env.outer));
		const t = getPrompt(c.req.param("id"));
		requireRole(user.login, t.agent, "approve");
		const r = await service.approvals.decide(user, relyingParty(), t.prompt, {
			...body,
			session,
		});
		return c.json({ ...r, approval: teamPrompt(r.approval, t.revision) });
	});
	team.get("/agents/:id/queue", async (c) => {
		const user = requireTeam(c);
		const id = c.req.param("id");
		const a = target(id).agent;
		requireRole(user.login, a, "queue.list");
		const q = await service.queue.list(user, a.id);
		target(id);
		return c.json({
			agentId: id,
			items: q.items.map((item) => {
				const msg = service.store.getMessage(item.messageId);
				const name = item.mine
					? "You"
					: (msg && service.registry.messageFor(msg, a)?.fromName) || "Agent";
				return {
					...item,
					agentId: id,
					from: { id: "", name },
					canEdit: false,
				};
			}),
		});
	});
	for (const action of ["withdraw", "promote"] as const)
		team.post(`/agents/:id/queue/:messageId/${action}`, async (c) => {
			const user = requireTeam(c);
			const id = c.req.param("id")!;
			const a = target(id).agent;
			requireRole(user.login, a, `queue.${action}`);
			await service.acting.runShared(
				user,
				`queue.${action}`,
				a.id,
				{ messageId: c.req.param("messageId") },
				() => target(id),
			);
			return c.json({ ok: true, receipt: null });
		});
	for (const resource of ["modes", "commands"] as const)
		team.get(`/agents/:id/${resource}`, async (c) => {
			const user = requireTeam(c);
			const id = c.req.param("id")!;
			const a = target(id).agent;
			requireRole(user.login, a, resource);
			const result = await service.controls[resource](a.id, user);
			target(id);
			return c.json(result);
		});
	for (const [path, op, key] of [
		["mode", "agents.mode", "mode"],
		["command", "agents.command", "line"],
		["controls/plan", "agents.plan", "planId"],
	] as const)
		team.post(`/agents/:id/${path}`, async (c) => {
			const user = requireTeam(c);
			const id = c.req.param("id")!;
			const a = target(id).agent;
			requireRole(user.login, a, op);
			const params = parse(
				z.record(z.string(), z.string().max(4000)),
				await jsonBody(c.env.outer),
			);
			if (!params[key]) fail("bad_request", "Missing command parameter");
			return c.json(
				await service.acting.runShared(
					user,
					op,
					a.id,
					{ [key]: params[key] },
					() => target(id),
				),
			);
		});
	team.post("/agents/:id/yolo", async (c) => {
		const user = requireTeam(c);
		const id = c.req.param("id")!;
		const a = target(id).agent;
		requireRole(user.login, a, "agents.yolo");
		const raw = await jsonObject(c.env.outer);
		const enabled = raw.enabled;
		if (typeof enabled !== "boolean")
			fail("bad_request", "enabled must be a boolean");
		return c.json(
			await service.acting.runShared(
				user,
				"agents.yolo",
				a.id,
				{ enabled },
				() => target(id),
			),
		);
	});

	api.get("/shared", (c) => {
		const viewer = who(c).login;
		return c.json({
			sessions: service.registry.live(true).flatMap((agent) => {
				const state = sharing.visible(agent, sharingOwner);
				return state
					? [
							{
								id: agent.id,
								name: agent.name,
								harness: agent.harness,
								revision: state.revision,
								role: sharing.roleFor(agent, sharingOwner, viewer),
							},
						]
					: [];
			}),
		});
	});
	const rev = z.number().int().positive();
	const revQuery = z.coerce.number().int().positive();
	const sharedRead = (
		path: string,
		op: string,
		fn: (
			c: Context<Env>,
			id: string,
			agent: ReturnType<typeof sharedSession>,
		) => unknown | Promise<unknown>,
	) =>
		api.get(path, async (c) => {
			requireSession(c);
			const revision = parse(revQuery, c.req.query("revision"));
			const id = c.req.param("id")!;
			const agent = sharedSession(id, revision);
			requireRole(who(c).login, agent, op);
			const res = await fn(c, id, agent);
			sharedSession(id, revision);
			return c.json(res);
		});
	api.get("/shared/:id/transcript", async (c) => {
		requireSession(c);
		const q = parse(
			z.object({ revision: revQuery, cursor: z.string().optional() }).strict(),
			c.req.query(),
		);
		const id = c.req.param("id");
		const agent = sharedSession(id, q.revision);
		requireRole(who(c).login, agent, "transcript.read");
		const page = await service.transcripts.page(id, q.cursor ?? null, who(c));
		sharedSession(id, q.revision);
		return c.json(page);
	});
	api.post("/shared/:id/send", async (c) => {
		requireSession(c);
		const body = parse(
			z
				.object({
					body: z.string().min(1).max(LIMITS.maxBody),
					revision: rev,
				})
				.strict(),
			await jsonBody(c),
		);
		const agent = sharedSession(c.req.param("id"), body.revision);
		requireRole(who(c).login, agent, "send");
		return c.json(await svc.send(who(c), { ids: [agent.id], body: body.body }));
	});
	api.post("/shared/:id/stop", async (c) => {
		requireSession(c);
		const body = parse(z.object({ revision: rev }).strict(), await jsonBody(c));
		const agent = sharedSession(c.req.param("id"), body.revision);
		requireRole(who(c).login, agent, "stop");
		return c.json(await service.stopAgent(who(c), agent.id));
	});
	sharedRead("/shared/:id/approvals", "approvals.read", (_c, _id, agent) =>
		service.approvals.recentFor(agent.id, 120_000, agent),
	);
	api.post("/shared/:id/approvals/:prompt", async (c) => {
		requireSession(c);
		const body = parse(DecideBody.extend({ revision: rev }), await jsonBody(c));
		const agent = sharedSession(c.req.param("id"), body.revision);
		requireRole(who(c).login, agent, "approve");
		const id = c.req.param("prompt");
		if (
			!service.approvals
				.recentFor(agent.id, 120_000, agent)
				.some((a) => a.requestId === id)
		)
			fail("not_found", "No such approval");
		return c.json(
			await service.approvals.decide(who(c), relyingParty(), id, {
				...body,
				session: c.get("session"),
			}),
		);
	});
	sharedRead("/shared/:id/role", "sharing.read", (c, _id, agent) => ({
		role: sharing.roleFor(agent, sharingOwner, who(c).login),
	}));
	sharedRead("/shared/:id/presence", "presence.read", (c, _id, agent) => ({
		viewers: svc.listSessionPresence(who(c), agent.id),
	}));
	sharedRead("/shared/:id/chat", "chat.read", (c, _id, agent) => {
		const sessionKey = sharing.sessionKey(agent);
		const sinceRaw = c.req.query("since");
		const limitRaw = c.req.query("limit");
		const since = sinceRaw !== undefined ? Number(sinceRaw) : undefined;
		const limit = limitRaw !== undefined ? Number(limitRaw) : undefined;
		return {
			items: svc.listSessionChat(who(c), sessionKey, {
				...(since !== undefined && Number.isFinite(since) ? { since } : {}),
				...(limit !== undefined && Number.isFinite(limit) ? { limit } : {}),
			}),
		};
	});
	api.post("/shared/:id/chat", async (c) => {
		requireSession(c);
		const body = parse(
			z
				.object({
					body: z.string().min(1).max(8000),
					revision: rev,
				})
				.strict(),
			await jsonBody(c),
		);
		const agent = sharedSession(c.req.param("id"), body.revision);
		requireRole(who(c).login, agent, "chat");
		return c.json(
			svc.postSessionChat(who(c), sharing.sessionKey(agent), body.body),
		);
	});
	api.get("/agents/:id/sharing", (c) => {
		const id = c.req.param("id");
		const url = service.registry.pool?.sharedSessionUrl?.(id);
		if (url) return c.json({ shared: true, url });
		const agent = service.registry.get(id);
		return c.json(
			agent && sharing.supported(agent)
				? {
						...sharing.get(agent, sharingOwner),
						...(agent.meta.acpProtect === "1" &&
							agent.status === "idle" && { canProtect: true }),
					}
				: { available: false },
		);
	});
	sharedRead("/shared/:id/queue", "queue.list", async (c, id, agent) => {
		const result = await service.queue.list(who(c), id);
		return result.items.map((item) => {
			const message = service.store.getMessage(item.messageId);
			const view = message && service.registry.messageFor(message, agent);
			return {
				messageId: item.messageId,
				name: item.mine ? "You" : view?.fromName,
				body: item.body,
				state: item.state,
				canWithdraw: item.canWithdraw,
				canPromote: item.canPromote,
			};
		});
	});
	sharedRead("/shared/:id/modes", "modes", (c, id) =>
		service.controls.modes(id, who(c)),
	);
	api.post("/shared/:id/act", async (c) => {
		requireSession(c);
		const body = parse(
			z
				.object({
					revision: rev,
					op: z.enum(ACTING_OPS),
					params: z.record(z.string(), z.unknown()),
				})
				.strict(),
			await jsonBody(c),
		);
		const id = c.req.param("id");
		const agent = sharedSession(id, body.revision);
		requireRole(who(c).login, agent, body.op);
		return c.json(
			await service.acting.runShared(who(c), body.op, id, body.params, () =>
				sharedSession(id, body.revision),
			),
		);
	});
	api.put("/agents/:id/sharing", async (c) => {
		requireSession(c);
		const change = parse(
			z
				.object({
					shared: z.boolean(),
					revision: z.number().int().nonnegative(),
					defaultRole: z.enum(["viewer", "participant", "editor"]).optional(),
				})
				.strict(),
			await jsonBody(c),
		);
		const agent = homeSession(c.req.param("id"));
		const state = sharing.change(
			agent,
			sharingOwner,
			change.shared,
			change.revision,
			principalLabel(who(c)),
			change.defaultRole,
		);
		if (state.revision !== change.revision)
			service.events.emit("agent", {
				action: "update",
				agent: service.registry.view(agent),
			});
		return c.json(
			change.defaultRole !== undefined
				? state
				: { shared: state.shared, revision: state.revision },
		);
	});

	return { teamLive, target };
}
