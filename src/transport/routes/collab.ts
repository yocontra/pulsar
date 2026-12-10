import { fail } from "../../rpc.ts";
import { listForgeIssues } from "../../service/forges.ts";
import { defined } from "../../service/util.ts";
import {
	AdvisorBody,
	AssertionOnlyBody,
	actingPost,
	actingSchemaPost,
	CommitteeBody,
	decodeParam,
	type HttpRouteContext,
	jsonBody,
	jsonObject,
	LaneCreateBody,
	LaneTasksBody,
	optionalJsonBody,
	parse,
	RoomArchiveBody,
	RoomCreateBody,
	RoomMemberBody,
	RoomMessageBody,
	RoomPinBody,
	ScheduleCreateBody,
	ScheduleUpdateBody,
	TerminalInputBody,
	TerminalOpenBody,
	TerminalResizeBody,
	who,
} from "../http-schemas.ts";

export function registerCollabRoutes(ctx: HttpRouteContext) {
	const { api, service } = ctx;
	api.post("/agents/:id/terminals", async (c) => {
		const body = parse(TerminalOpenBody, await optionalJsonBody(c));
		const { assertion, ...params } = body;
		return c.json(
			await service.openTerminal(who(c), c.req.param("id"), params, assertion),
		);
	});
	api.get("/terminals", async (c) =>
		c.json({ items: await service.listTerminals(who(c)) }),
	);
	api.get("/terminals/:termId/stream", (c) => {
		const termId = decodeParam(c.req.param("termId"));
		const body = service.streamTerminal(who(c), termId, c.req.raw.signal);
		return new Response(body, {
			headers: {
				"Content-Type": "text/event-stream; charset=utf-8",
				"Cache-Control": "no-cache",
				"X-Accel-Buffering": "no",
			},
		});
	});
	api.post("/terminals/:termId/input", async (c) => {
		const termId = decodeParam(c.req.param("termId"));
		const body = parse(TerminalInputBody, await jsonBody(c));
		return c.json(await service.writeTerminal(who(c), termId, body.data));
	});
	api.post("/terminals/:termId/resize", async (c) => {
		const termId = decodeParam(c.req.param("termId"));
		const body = parse(TerminalResizeBody, await jsonBody(c));
		return c.json(
			await service.resizeTerminal(who(c), termId, body.cols, body.rows),
		);
	});
	api.delete("/terminals/:termId", async (c) => {
		const termId = decodeParam(c.req.param("termId"));
		return c.json(await service.closeTerminal(who(c), termId));
	});
	api.get("/rooms", (c) => {
		service.authorize(who(c), "rooms.list");
		return c.json({
			items: service.rooms.list(c.req.query("archived") === "1"),
		});
	});
	api.post("/rooms", async (c) => {
		const sender = service.roomSender(who(c), "rooms.create");
		const body = parse(RoomCreateBody, await jsonBody(c));
		return c.json({ room: await service.rooms.createOrUpdate(sender, body) });
	});
	api.post("/rooms/committee", async (c) => {
		const sender = service.roomSender(who(c), "rooms.committee");
		const body = parse(CommitteeBody, await jsonBody(c));
		return c.json(await service.rooms.startCommittee(sender, body));
	});
	api.post("/rooms/advisor", async (c) => {
		const sender = service.roomSender(who(c), "rooms.advisor");
		const body = parse(AdvisorBody, await jsonBody(c));
		return c.json(await service.rooms.startAdvisor(sender, body));
	});
	api.get("/rooms/:slug", (c) => {
		const sender = service.roomSender(who(c), "rooms.get");
		const sinceRaw = c.req.query("sinceSeq");
		const limitRaw = c.req.query("limit");
		const sinceSeq = sinceRaw !== undefined ? Number(sinceRaw) : undefined;
		const limit = limitRaw !== undefined ? Number(limitRaw) : undefined;
		return c.json(
			service.rooms.get(c.req.param("slug"), {
				...(Number.isFinite(sinceSeq) ? { sinceSeq } : {}),
				...(Number.isFinite(limit) ? { limit } : {}),
				readerId: sender.id,
			}),
		);
	});
	api.post("/rooms/:slug/messages", async (c) => {
		const sender = service.roomSender(who(c), "rooms.post");
		const body = parse(RoomMessageBody, await jsonBody(c));
		return c.json(await service.rooms.post(sender, c.req.param("slug"), body));
	});
	api.post("/rooms/:slug/members", async (c) => {
		const sender = service.roomSender(who(c), "rooms.join");
		const body = parse(RoomMemberBody, await jsonBody(c));
		return c.json({
			room: await service.rooms.join(
				sender,
				c.req.param("slug"),
				body.member,
				body.role,
			),
		});
	});
	api.delete("/rooms/:slug/members/:memberId", (c) => {
		service.authorize(who(c), "rooms.leave");
		const memberId = decodeParam(c.req.param("memberId"));
		return c.json({
			room: service.rooms.leave(c.req.param("slug"), memberId),
		});
	});
	api.post("/rooms/:slug/messages/:msgId/pin", async (c) => {
		service.authorize(who(c), "rooms.pin");
		const body = parse(RoomPinBody, await optionalJsonBody(c));
		return c.json({
			roomMessage: service.rooms.pin(
				c.req.param("slug"),
				c.req.param("msgId"),
				body.pinned,
			),
		});
	});
	api.post("/rooms/:slug/archive", async (c) => {
		service.authorize(who(c), "rooms.archive");
		const body = parse(RoomArchiveBody, await optionalJsonBody(c));
		return c.json({
			room: service.rooms.archive(c.req.param("slug"), body.archived),
		});
	});
	api.get("/settings/integrations", async (c) => {
		service.authorize(who(c), "settings.integrations.read");
		return c.json(await service.integrationsStatus());
	});
	actingPost(ctx, "/settings/integrations", "settings.integrations");
	api.get("/settings/guardrails", (c) => {
		service.authorize(who(c), "guardrails.list");
		return c.json({ rules: service.guardrails.list() });
	});
	actingPost(ctx, "/settings/guardrails", "settings.guardrails", {
		method: "put",
	});
	api.get("/hitl", (c) => {
		service.authorize(who(c), "hitl.list");
		const statusRaw = c.req.query("status");
		const status =
			statusRaw === "pending" ||
			statusRaw === "answered" ||
			statusRaw === "dismissed" ||
			statusRaw === "expired"
				? statusRaw
				: undefined;
		const agentId = c.req.query("agentId") || undefined;
		return c.json({ items: service.hitl.list({ status, agentId }) });
	});
	api.get("/hitl/:id/visual", (c) => {
		service.authorize(who(c), "hitl.get");
		const id = c.req.param("id");
		const req = service.hitl.get(id);
		if (!req) fail("not_found", `No HITL request ${id}.`);
		const html = service.hitl.renderVisualHtml(req);
		return new Response(html, {
			status: 200,
			headers: {
				"Content-Type": "text/html; charset=utf-8",
				"Content-Security-Policy":
					"sandbox allow-scripts; default-src 'none'; style-src 'unsafe-inline'; script-src 'unsafe-inline'; img-src data:; font-src data:;",
				"X-Content-Type-Options": "nosniff",
				"Cache-Control": "no-store",
			},
		});
	});
	actingPost(ctx, "/hitl/:id/respond", "hitl.respond", {
		optional: true,
		params: (c, p) => ({ id: c.req.param("id"), ...p }),
	});
	api.post("/hitl/:id/secret", async (c) => {
		const body = await jsonObject(c);
		const value = typeof body.value === "string" ? body.value : "";
		if (!value.trim()) fail("bad_request", "Secret value cannot be empty.");
		const id = c.req.param("id");
		// Passkey verification & audit receive ONLY { id } — never the plaintext secret.
		await service.acting.run(
			who(c),
			"secrets.release",
			{},
			{ id },
			body.assertion,
		);
		return c.json(await service.releaseHitlSecretFromApp(who(c), id, value));
	});
	api.get("/forges/issues", async (c) => {
		service.authorize(who(c), "forges.issues");
		const q = c.req.query();
		const prov =
			q.provider === "github" ||
			q.provider === "gitlab" ||
			q.provider === "linear" ||
			q.provider === "jira"
				? q.provider
				: "all";
		return c.json(
			await listForgeIssues({
				...defined({ cwd: q.cwd || undefined, query: q.query || undefined }),
				provider: prov,
				...(q.limit ? { limit: Number(q.limit) || 20 } : {}),
			}),
		);
	});
	// Bus Task Lanes, Durable Workflows & Cron/Heartbeat Schedules.
	api.get("/lanes", (c) => {
		service.authorize(who(c), "lanes.list");
		const includeArchived = c.req.query("archived") === "1";
		return c.json({ items: service.lanes.list({ includeArchived }) });
	});
	api.get("/lanes/:slug", (c) => {
		service.authorize(who(c), "lanes.get");
		const d = service.lanes.get(c.req.param("slug"));
		if (!d) fail("not_found", `No lane lane:${c.req.param("slug")}.`);
		return c.json(d);
	});
	actingSchemaPost(ctx, "/lanes", "lanes.manage", LaneCreateBody, {
		params: (_c, p) => ({ ...p, action: "create" }),
	});
	actingSchemaPost(ctx, "/lanes/:slug/tasks", "lanes.manage", LaneTasksBody, {
		params: (c, p) => ({
			...p,
			action: "add_tasks",
			slug: c.req.param("slug"),
		}),
	});
	actingPost(ctx, "/lanes/:slug/claim", "lanes.manage", {
		optional: true,
		params: (c, p) => ({ ...p, action: "claim", slug: c.req.param("slug") }),
	});
	actingPost(ctx, "/lanes/tasks/:taskId/action", "lanes.manage", {
		params: (c, p) => ({ taskId: c.req.param("taskId"), ...p }),
	});
	api.get("/schedules", (c) => {
		service.authorize(who(c), "schedules.list");
		return c.json({ items: service.schedules.list() });
	});
	api.get("/schedules/:id", (c) => {
		service.authorize(who(c), "schedules.get");
		const s = service.schedules.get(c.req.param("id"));
		if (!s) fail("not_found", `No schedule ${c.req.param("id")}.`);
		return c.json({ schedule: s });
	});
	api.get("/schedules/:id/runs", (c) => {
		service.authorize(who(c), "schedules.runs");
		return c.json({ items: service.schedules.runs(c.req.param("id")) });
	});
	actingSchemaPost(ctx, "/schedules", "schedules.manage", ScheduleCreateBody, {
		params: (_c, p) => ({ ...p, action: "create" }),
	});
	actingSchemaPost(
		ctx,
		"/schedules/:id",
		"schedules.manage",
		ScheduleUpdateBody,
		{
			method: "patch",
			params: (c, p) => ({ action: "update", id: c.req.param("id"), ...p }),
		},
	);
	actingPost(ctx, "/schedules/:id/action", "schedules.manage", {
		params: (c, p) => ({ id: c.req.param("id"), ...p }),
	});
	actingSchemaPost(
		ctx,
		"/schedules/:id",
		"schedules.manage",
		AssertionOnlyBody,
		{
			method: "delete",
			optional: true,
			params: (c) => ({ action: "delete", id: c.req.param("id") }),
		},
	);
	api.get("/workflows", async (c) => {
		service.authorize(who(c), "workflows.list");
		return c.json({ items: await service.workflows.list() });
	});
	api.get("/workflows/runs", (c) => {
		service.authorize(who(c), "workflows.runs");
		const name = c.req.query("name") || undefined;
		return c.json({ items: service.workflows.runs(name) });
	});
	actingPost(ctx, "/workflows", "workflows.manage", {
		params: (_c, p) => ({ action: "save", ...p }),
	});
	actingPost(ctx, "/workflows/:name/run", "workflows.manage", {
		optional: true,
		params: (c, p) => ({ name: c.req.param("name"), ...p }),
	});
}
