import type { Context } from "hono";
import type { z } from "zod";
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
	type Env,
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
	const getAuthed = (
		path: string,
		op: Parameters<typeof service.authorize>[1],
		fn: (c: Context<Env>) => unknown,
	) =>
		api.get(path, async (c) => {
			service.authorize(who(c), op);
			return c.json(await fn(c));
		});
	const roomPost = <T>(
		path: string,
		op: Parameters<typeof service.roomSender>[1],
		schema: z.ZodType<T>,
		fn: (
			sender: ReturnType<typeof service.roomSender>,
			c: Context<Env>,
			body: T,
		) => Promise<unknown>,
	) =>
		api.post(path, async (c) => {
			const sender = service.roomSender(who(c), op);
			return c.json(await fn(sender, c, parse(schema, await jsonBody(c))));
		});
	const termIdOf = (c: Context<Env>) => decodeParam(c.req.param("termId")!);
	const p = (c: Context<Env>, k: string) => c.req.param(k)!;

	api.post("/agents/:id/terminals", async (c) => {
		const { assertion, ...params } = parse(
			TerminalOpenBody,
			await optionalJsonBody(c),
		);
		return c.json(
			await service.openTerminal(who(c), c.req.param("id"), params, assertion),
		);
	});
	api.get("/terminals", async (c) =>
		c.json({ items: await service.listTerminals(who(c)) }),
	);
	api.get("/terminals/:termId/stream", (c) => {
		const body = service.streamTerminal(who(c), termIdOf(c), c.req.raw.signal);
		return new Response(body, {
			headers: {
				"Content-Type": "text/event-stream; charset=utf-8",
				"Cache-Control": "no-cache",
				"X-Accel-Buffering": "no",
			},
		});
	});
	api.post("/terminals/:termId/input", async (c) => {
		const body = parse(TerminalInputBody, await jsonBody(c));
		return c.json(await service.writeTerminal(who(c), termIdOf(c), body.data));
	});
	api.post("/terminals/:termId/resize", async (c) => {
		const body = parse(TerminalResizeBody, await jsonBody(c));
		return c.json(
			await service.resizeTerminal(who(c), termIdOf(c), body.cols, body.rows),
		);
	});
	api.delete("/terminals/:termId", async (c) =>
		c.json(await service.closeTerminal(who(c), termIdOf(c))),
	);
	getAuthed("/rooms", "rooms.list", (c) => ({
		items: service.rooms.list(c.req.query("archived") === "1"),
	}));
	roomPost("/rooms", "rooms.create", RoomCreateBody, async (s, _c, b) => ({
		room: await service.rooms.createOrUpdate(s, b),
	}));
	roomPost("/rooms/committee", "rooms.committee", CommitteeBody, (s, _c, b) =>
		service.rooms.startCommittee(s, b),
	);
	roomPost("/rooms/advisor", "rooms.advisor", AdvisorBody, (s, _c, b) =>
		service.rooms.startAdvisor(s, b),
	);
	api.get("/rooms/:slug", (c) => {
		const sender = service.roomSender(who(c), "rooms.get");
		const sinceSeq = Number(c.req.query("sinceSeq"));
		const limit = Number(c.req.query("limit"));
		return c.json(
			service.rooms.get(c.req.param("slug"), {
				...(c.req.query("sinceSeq") !== undefined && Number.isFinite(sinceSeq)
					? { sinceSeq }
					: {}),
				...(c.req.query("limit") !== undefined && Number.isFinite(limit)
					? { limit }
					: {}),
				readerId: sender.id,
			}),
		);
	});
	roomPost("/rooms/:slug/messages", "rooms.post", RoomMessageBody, (s, c, b) =>
		service.rooms.post(s, p(c, "slug"), b),
	);
	roomPost(
		"/rooms/:slug/members",
		"rooms.join",
		RoomMemberBody,
		async (s, c, b) => ({
			room: await service.rooms.join(s, p(c, "slug"), b.member, b.role),
		}),
	);
	api.delete("/rooms/:slug/members/:memberId", (c) => {
		service.authorize(who(c), "rooms.leave");
		return c.json({
			room: service.rooms.leave(
				c.req.param("slug"),
				decodeParam(c.req.param("memberId")),
			),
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
	getAuthed("/settings/integrations", "settings.integrations.read", () =>
		service.integrationsStatus(),
	);
	actingPost(ctx, "/settings/integrations", "settings.integrations");
	getAuthed("/settings/guardrails", "guardrails.list", () => ({
		rules: service.guardrails.list(),
	}));
	actingPost(ctx, "/settings/guardrails", "settings.guardrails", {
		method: "put",
	});
	getAuthed("/hitl", "hitl.list", (c) => {
		const s = c.req.query("status");
		const status =
			s === "pending" ||
			s === "answered" ||
			s === "dismissed" ||
			s === "expired"
				? s
				: undefined;
		return {
			items: service.hitl.list({
				status,
				agentId: c.req.query("agentId") || undefined,
				limit: Math.trunc(Number(c.req.query("limit"))) || undefined,
			}),
		};
	});
	getAuthed("/hitl/:id", "hitl.get", (c) => {
		const id = c.req.param("id") ?? "";
		return {
			request:
				service.hitl.get(id) ?? fail("not_found", `No HITL request ${id}.`),
		};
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
		await service.acting.run(
			who(c),
			"secrets.release",
			{},
			{ id },
			body.assertion,
		);
		return c.json(await service.releaseHitlSecretFromApp(who(c), id, value));
	});
	getAuthed("/forges/issues", "forges.issues", (c) => {
		const q = c.req.query();
		const prov =
			q.provider === "github" ||
			q.provider === "gitlab" ||
			q.provider === "linear" ||
			q.provider === "jira"
				? q.provider
				: "all";
		return listForgeIssues({
			...defined({ cwd: q.cwd || undefined, query: q.query || undefined }),
			provider: prov,
			...(q.limit ? { limit: Number(q.limit) || 20 } : {}),
		});
	});
	getAuthed("/lanes", "lanes.list", (c) => ({
		items: service.lanes.list({
			includeArchived: c.req.query("archived") === "1",
		}),
	}));
	getAuthed("/lanes/:slug", "lanes.get", (c) => {
		const d = service.lanes.get(p(c, "slug"));
		if (!d) fail("not_found", `No lane lane:${p(c, "slug")}.`);
		return d;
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
	getAuthed("/schedules", "schedules.list", () => ({
		items: service.schedules.list(),
	}));
	getAuthed("/schedules/:id", "schedules.get", (c) => {
		const s = service.schedules.get(p(c, "id"));
		if (!s) fail("not_found", `No schedule ${p(c, "id")}.`);
		return { schedule: s };
	});
	getAuthed("/schedules/:id/runs", "schedules.runs", (c) => ({
		items: service.schedules.runs(p(c, "id")),
	}));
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
	getAuthed("/workflows", "workflows.list", async () => ({
		items: await service.workflows.list(),
	}));
	getAuthed("/workflows/runs", "workflows.runs", (c) => ({
		items: service.workflows.runs(c.req.query("name") || undefined),
	}));
	actingPost(ctx, "/workflows", "workflows.manage", {
		params: (_c, p) => ({ action: "save", ...p }),
	});
	actingPost(ctx, "/workflows/:name/run", "workflows.manage", {
		optional: true,
		params: (c, p) => ({ name: c.req.param("name"), ...p }),
	});
}
