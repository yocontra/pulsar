import { RpcError } from "../../rpc.ts";
import { listForgeIssues } from "../../service/forges.ts";
import {
	AdvisorBody,
	AssertionOnlyBody,
	CommitteeBody,
	decodeParam,
	type HttpRouteContext,
	jsonBody,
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
		const all = c.req.query("archived") === "1";
		return c.json(service.listRooms(who(c), all));
	});
	api.post("/rooms", async (c) => {
		const body = parse(RoomCreateBody, await jsonBody(c));
		return c.json(await service.createRoom(who(c), body));
	});
	api.post("/rooms/committee", async (c) => {
		const body = parse(CommitteeBody, await jsonBody(c));
		return c.json(await service.startCommittee(who(c), body));
	});
	api.post("/rooms/advisor", async (c) => {
		const body = parse(AdvisorBody, await jsonBody(c));
		return c.json(await service.startAdvisor(who(c), body));
	});
	api.get("/rooms/:slug", (c) => {
		const sinceRaw = c.req.query("sinceSeq");
		const limitRaw = c.req.query("limit");
		const sinceSeq = sinceRaw !== undefined ? Number(sinceRaw) : undefined;
		const limit = limitRaw !== undefined ? Number(limitRaw) : undefined;
		return c.json(
			service.getRoom(who(c), c.req.param("slug"), {
				...(Number.isFinite(sinceSeq) ? { sinceSeq } : {}),
				...(Number.isFinite(limit) ? { limit } : {}),
			}),
		);
	});
	api.post("/rooms/:slug/messages", async (c) => {
		const body = parse(RoomMessageBody, await jsonBody(c));
		return c.json(
			await service.postRoomMessage(who(c), c.req.param("slug"), body),
		);
	});
	api.post("/rooms/:slug/members", async (c) => {
		const body = parse(RoomMemberBody, await jsonBody(c));
		return c.json(
			await service.joinRoom(
				who(c),
				c.req.param("slug"),
				body.member,
				body.role,
			),
		);
	});
	api.delete("/rooms/:slug/members/:memberId", (c) => {
		const memberId = decodeParam(c.req.param("memberId"));
		return c.json(service.leaveRoom(who(c), c.req.param("slug"), memberId));
	});
	api.post("/rooms/:slug/messages/:msgId/pin", async (c) => {
		const body = parse(RoomPinBody, await optionalJsonBody(c));
		return c.json(
			service.pinRoomMessage(
				who(c),
				c.req.param("slug"),
				c.req.param("msgId"),
				body.pinned,
			),
		);
	});
	api.post("/rooms/:slug/archive", async (c) => {
		const body = parse(RoomArchiveBody, await optionalJsonBody(c));
		return c.json(
			service.archiveRoom(who(c), c.req.param("slug"), body.archived),
		);
	});
	api.get("/settings/integrations", async (c) => {
		service.authorize(who(c), "settings.integrations.read");
		return c.json(await service.integrationsStatus());
	});
	api.post("/settings/integrations", async (c) => {
		const raw = await jsonBody(c);
		if (!raw || typeof raw !== "object" || Array.isArray(raw))
			throw new RpcError("bad_request", "the body must be an object");
		const { assertion, ...params } = raw as Record<string, unknown>;
		return c.json(
			await service.acting.run(
				who(c),
				"settings.integrations",
				{},
				params,
				assertion,
			),
		);
	});
	api.get("/settings/guardrails", (c) => {
		service.authorize(who(c), "guardrails.list");
		return c.json({ rules: service.guardrails.list() });
	});
	api.put("/settings/guardrails", async (c) => {
		const raw = await jsonBody(c);
		if (!raw || typeof raw !== "object" || Array.isArray(raw))
			throw new RpcError("bad_request", "the body must be an object");
		const { assertion, ...params } = raw as Record<string, unknown>;
		return c.json(
			await service.acting.run(
				who(c),
				"settings.guardrails",
				{},
				params,
				assertion,
			),
		);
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
		if (!req) throw new RpcError("not_found", `No HITL request ${id}.`);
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
	api.post("/hitl/:id/respond", async (c) => {
		const raw = await optionalJsonBody(c);
		if (!raw || typeof raw !== "object" || Array.isArray(raw))
			throw new RpcError("bad_request", "the body must be an object");
		const { assertion, ...params } = raw as Record<string, unknown>;
		return c.json(
			await service.acting.run(
				who(c),
				"hitl.respond",
				{},
				{ id: c.req.param("id"), ...params },
				assertion,
			),
		);
	});
	api.post("/hitl/:id/secret", async (c) => {
		const raw = await jsonBody(c);
		if (!raw || typeof raw !== "object" || Array.isArray(raw))
			throw new RpcError("bad_request", "the body must be an object");
		const body = raw as Record<string, unknown>;
		const value = typeof body.value === "string" ? body.value : "";
		if (!value.trim()) {
			throw new RpcError("bad_request", "Secret value cannot be empty.");
		}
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
				...(q.cwd ? { cwd: q.cwd } : {}),
				provider: prov,
				...(q.query ? { query: q.query } : {}),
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
		if (!d)
			throw new RpcError("not_found", `No lane lane:${c.req.param("slug")}.`);
		return c.json(d);
	});
	api.post("/lanes", async (c) => {
		const { assertion, ...params } = parse(LaneCreateBody, await jsonBody(c));
		return c.json(
			await service.acting.run(
				who(c),
				"lanes.manage",
				{},
				{ ...params, action: "create" },
				assertion,
			),
		);
	});
	api.post("/lanes/:slug/tasks", async (c) => {
		const { assertion, ...params } = parse(LaneTasksBody, await jsonBody(c));
		return c.json(
			await service.acting.run(
				who(c),
				"lanes.manage",
				{},
				{ ...params, action: "add_tasks", slug: c.req.param("slug") },
				assertion,
			),
		);
	});
	api.post("/lanes/:slug/claim", async (c) => {
		const raw = await optionalJsonBody(c);
		if (!raw || typeof raw !== "object" || Array.isArray(raw))
			throw new RpcError("bad_request", "the body must be an object");
		const { assertion, ...params } = raw as Record<string, unknown>;
		return c.json(
			await service.acting.run(
				who(c),
				"lanes.manage",
				{},
				{ ...params, action: "claim", slug: c.req.param("slug") },
				assertion,
			),
		);
	});
	api.post("/lanes/tasks/:taskId/action", async (c) => {
		const raw = (await jsonBody(c)) as Record<string, unknown>;
		if (!raw || typeof raw !== "object" || Array.isArray(raw))
			throw new RpcError("bad_request", "body must be an object");
		const { assertion, ...params } = raw;
		return c.json(
			await service.acting.run(
				who(c),
				"lanes.manage",
				{},
				{ taskId: c.req.param("taskId"), ...params },
				assertion,
			),
		);
	});
	api.get("/schedules", (c) => {
		service.authorize(who(c), "schedules.list");
		return c.json({ items: service.schedules.list() });
	});
	api.get("/schedules/:id", (c) => {
		service.authorize(who(c), "schedules.get");
		const s = service.schedules.get(c.req.param("id"));
		if (!s)
			throw new RpcError("not_found", `No schedule ${c.req.param("id")}.`);
		return c.json({ schedule: s });
	});
	api.get("/schedules/:id/runs", (c) => {
		service.authorize(who(c), "schedules.runs");
		return c.json({ items: service.schedules.runs(c.req.param("id")) });
	});
	api.post("/schedules", async (c) => {
		const { assertion, ...params } = parse(
			ScheduleCreateBody,
			await jsonBody(c),
		);
		return c.json(
			await service.acting.run(
				who(c),
				"schedules.manage",
				{},
				{ ...params, action: "create" },
				assertion,
			),
		);
	});
	api.patch("/schedules/:id", async (c) => {
		const { assertion, ...params } = parse(
			ScheduleUpdateBody,
			await jsonBody(c),
		);
		return c.json(
			await service.acting.run(
				who(c),
				"schedules.manage",
				{},
				{ action: "update", id: c.req.param("id"), ...params },
				assertion,
			),
		);
	});
	api.post("/schedules/:id/action", async (c) => {
		const raw = (await jsonBody(c)) as Record<string, unknown>;
		if (!raw || typeof raw !== "object" || Array.isArray(raw))
			throw new RpcError("bad_request", "body must be an object");
		const { assertion, ...params } = raw;
		return c.json(
			await service.acting.run(
				who(c),
				"schedules.manage",
				{},
				{ id: c.req.param("id"), ...params },
				assertion,
			),
		);
	});
	api.delete("/schedules/:id", async (c) => {
		const body = parse(AssertionOnlyBody, await optionalJsonBody(c));
		return c.json(
			await service.acting.run(
				who(c),
				"schedules.manage",
				{},
				{ action: "delete", id: c.req.param("id") },
				body.assertion,
			),
		);
	});
	api.get("/workflows", async (c) => {
		service.authorize(who(c), "workflows.list");
		return c.json({ items: await service.workflows.list() });
	});
	api.get("/workflows/runs", (c) => {
		service.authorize(who(c), "workflows.runs");
		const name = c.req.query("name") || undefined;
		return c.json({ items: service.workflows.runs(name) });
	});
	api.post("/workflows", async (c) => {
		const raw = await jsonBody(c);
		if (!raw || typeof raw !== "object" || Array.isArray(raw))
			throw new RpcError("bad_request", "the body must be an object");
		const { assertion, ...params } = raw as Record<string, unknown>;
		return c.json(
			await service.acting.run(
				who(c),
				"workflows.manage",
				{},
				{ action: "save", ...params },
				assertion,
			),
		);
	});
	api.post("/workflows/:name/run", async (c) => {
		const raw = await optionalJsonBody(c);
		if (!raw || typeof raw !== "object" || Array.isArray(raw))
			throw new RpcError("bad_request", "the body must be an object");
		const { assertion, ...params } = raw as Record<string, unknown>;
		return c.json(
			await service.acting.run(
				who(c),
				"workflows.manage",
				{},
				{ name: c.req.param("name"), ...params },
				assertion,
			),
		);
	});
}
