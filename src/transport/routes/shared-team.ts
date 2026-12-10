import { type Context, Hono } from "hono";
import { z } from "zod";
import type { AgentRow, Approval, AttentionItem } from "../../http/wire.ts";
import { RpcError } from "../../rpc.ts";
import { ACTING_OPS } from "../../service/authorize.ts";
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
	const homeSession = (id: string) => {
		const agent = service.registry.get(id);
		if (!agent)
			throw new RpcError("not_found", "No local session with that ID");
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
			throw new RpcError("not_found", "No such shared session");
		return agent;
	};
	// The normal app reads the same tree and session shapes for a teammate.
	// This router has no fallback to the owner's routes.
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
			throw new RpcError("not_found", "No such shared session");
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
		if (!approval) throw new RpcError("not_found", "No such approval");
		return { ...t, approval };
	};

	team.get("/tree", (c) =>
		c.json(teamViews.tree(parse(Q.tree, c.req.query()))),
	);
	team.get("/tree/:id/children", (c) =>
		c.json(
			teamViews.children(c.req.param("id"), parse(Q.children, c.req.query())),
		),
	);
	team.get("/agents", (c) =>
		c.json(teamViews.agents(parse(Q.agents, c.req.query()))),
	);
	team.get("/recent", (c) =>
		c.json(teamViews.recent(parse(Q.recent, c.req.query()).limit)),
	);
	team.get("/facets", (c) =>
		c.json(teamViews.facets(parse(Q.facets, c.req.query()))),
	);
	team.get("/search", (c) =>
		c.json(teamViews.search(parse(Q.search, c.req.query()).q)),
	);
	team.get("/agents/:id", (c) => {
		const id = c.req.param("id");
		if (id.startsWith("shared:")) return c.json(teamRow(target(id).agent));
		const agent = service.registry.get(id);
		if (
			!agent ||
			agent.status === "gone" ||
			!sharing.visible(agent, sharingOwner)
		)
			throw new RpcError("not_found", "No such shared session");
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
		const id = c.req.param("id");
		const a = target(id).agent;
		const q = parse(Q.transcript, c.req.query());
		const page = await service.transcripts.page(
			a.id,
			q.cursor ?? null,
			who(c.env.outer),
		);
		target(id);
		return c.json(page);
	});
	team.post("/send", async (c) => {
		requireSession(c.env.outer);
		const body = parse(SendBody, await jsonBody(c.env.outer));
		if (
			body.ids?.length !== 1 ||
			body.to ||
			body.resolveToken ||
			body.viaParent ||
			body.imageRefs ||
			body.forwardRefs
		)
			throw new RpcError("forbidden", "Select one shared session");
		const t = target(body.ids[0]!);
		const result = await svc.send(who(c.env.outer), {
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
		requireSession(c.env.outer);
		const id = c.req.param("id");
		return c.json({
			...(await service.stopAgent(who(c.env.outer), target(id).agent.id)),
			agentId: id,
		});
	});
	team.get("/approvals/:id", (c) => {
		requireSession(c.env.outer);
		const t = getPrompt(c.req.param("id"));
		return c.json(teamPrompt(t.approval, t.revision));
	});
	team.post("/approvals/:id/decide", async (c) => {
		requireSession(c.env.outer);
		const session = c.env.outer.get("session");
		const body = parse(DecideBody, await jsonBody(c.env.outer));
		const t = getPrompt(c.req.param("id"));
		const r = await service.approvals.decide(
			who(c.env.outer),
			relyingParty(),
			t.prompt,
			{ ...body, session },
		);
		return c.json({ ...r, approval: teamPrompt(r.approval, t.revision) });
	});
	team.get("/agents/:id/queue", async (c) => {
		requireSession(c.env.outer);
		const id = c.req.param("id");
		const a = target(id).agent;
		const q = await service.queue.list(who(c.env.outer), a.id);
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
			requireSession(c.env.outer);
			const id = c.req.param("id");
			await service.acting.runShared(
				who(c.env.outer),
				`queue.${action}`,
				target(id).agent.id,
				{ messageId: c.req.param("messageId") },
				() => target(id),
			);
			return c.json({ ok: true, receipt: null });
		});
	for (const resource of ["modes", "commands"] as const)
		team.get(`/agents/:id/${resource}`, async (c) => {
			requireSession(c.env.outer);
			const id = c.req.param("id");
			const result = await service.controls[resource](
				target(id).agent.id,
				who(c.env.outer),
			);
			target(id);
			return c.json(result);
		});
	for (const [path, op, key] of [
		["mode", "agents.mode", "mode"],
		["command", "agents.command", "line"],
		["controls/plan", "agents.plan", "planId"],
	] as const)
		team.post(`/agents/:id/${path}`, async (c) => {
			requireSession(c.env.outer);
			const id = c.req.param("id");
			const params = parse(
				z.record(z.string(), z.string().max(4000)),
				await jsonBody(c.env.outer),
			);
			if (!params[key])
				throw new RpcError("bad_request", "Missing command parameter");
			return c.json(
				await service.acting.runShared(
					who(c.env.outer),
					op,
					target(id).agent.id,
					{ [key]: params[key] },
					() => target(id),
				),
			);
		});
	team.post("/agents/:id/yolo", async (c) => {
		requireSession(c.env.outer);
		const id = c.req.param("id");
		const raw = await jsonBody(c.env.outer);
		if (!raw || typeof raw !== "object" || Array.isArray(raw))
			throw new RpcError("bad_request", "the body must be an object");
		const enabled = (raw as { enabled?: unknown }).enabled;
		if (typeof enabled !== "boolean")
			throw new RpcError("bad_request", "enabled must be a boolean");
		return c.json(
			await service.acting.runShared(
				who(c.env.outer),
				"agents.yolo",
				target(id).agent.id,
				{ enabled },
				() => target(id),
			),
		);
	});

	api.get("/shared", (c) =>
		c.json({
			sessions: service.registry.live(true).flatMap((agent) => {
				const state = sharing.visible(agent, sharingOwner);
				return state
					? [
							{
								id: agent.id,
								name: agent.name,
								harness: agent.harness,
								revision: state.revision,
							},
						]
					: [];
			}),
		}),
	);
	const rev = z.number().int().positive();
	api.get("/shared/:id/transcript", async (c) => {
		requireSession(c);
		const q = parse(
			z
				.object({
					revision: z.coerce.number().int().positive(),
					cursor: z.string().optional(),
				})
				.strict(),
			c.req.query(),
		);
		const id = c.req.param("id");
		sharedSession(id, q.revision);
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
		return c.json(await svc.send(who(c), { ids: [agent.id], body: body.body }));
	});
	api.post("/shared/:id/stop", async (c) => {
		requireSession(c);
		const body = parse(z.object({ revision: rev }).strict(), await jsonBody(c));
		return c.json(
			await service.stopAgent(
				who(c),
				sharedSession(c.req.param("id"), body.revision).id,
			),
		);
	});
	api.get("/shared/:id/approvals", (c) => {
		requireSession(c);
		const q = parse(
			z.object({ revision: z.coerce.number().int().positive() }).strict(),
			c.req.query(),
		);
		const agent = sharedSession(c.req.param("id"), q.revision);
		return c.json(service.approvals.recentFor(agent.id, 120_000, agent));
	});
	api.post("/shared/:id/approvals/:prompt", async (c) => {
		requireSession(c);
		const body = parse(DecideBody.extend({ revision: rev }), await jsonBody(c));
		const agent = sharedSession(c.req.param("id"), body.revision);
		const id = c.req.param("prompt");
		if (
			!service.approvals
				.recentFor(agent.id, 120_000, agent)
				.some((a) => a.requestId === id)
		)
			throw new RpcError("not_found", "No such approval");
		return c.json(
			await service.approvals.decide(who(c), relyingParty(), id, {
				decision: body.decision,
				note: body.note,
				answer: body.answer,
				inputHash: body.inputHash,
				sessionRules: body.sessionRules,
				session: c.get("session"),
			}),
		);
	});
	api.get("/agents/:id/sharing", (c) => {
		const id = c.req.param("id");
		const url = service.registry.pool?.sharedSessionUrl?.(id);
		if (url) return c.json({ shared: true, url });
		const agent = service.registry.get(id);
		return c.json(
			agent && sharing.supported(agent)
				? sharing.get(agent, sharingOwner)
				: { available: false },
		);
	});
	api.get("/shared/:id/queue", async (c) => {
		requireSession(c);
		const id = c.req.param("id");
		const revision = parse(
			z.coerce.number().int().positive(),
			c.req.query("revision"),
		);
		sharedSession(id, revision);
		const result = await service.queue.list(who(c), id);
		const agent = sharedSession(id, revision);
		return c.json(
			result.items.map((item) => {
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
			}),
		);
	});
	api.get("/shared/:id/modes", async (c) => {
		requireSession(c);
		const revision = parse(
			z.coerce.number().int().positive(),
			c.req.query("revision"),
		);
		const id = c.req.param("id");
		sharedSession(id, revision);
		const modes = await service.controls.modes(id, who(c));
		sharedSession(id, revision);
		return c.json(modes);
	});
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
		sharedSession(id, body.revision);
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
		);
		if (state.revision !== change.revision)
			service.events.emit("agent", {
				action: "update",
				agent: service.registry.view(agent),
			});
		return c.json(state);
	});

	return { teamLive, target };
}
