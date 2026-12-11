import { z } from "zod";
import { fail } from "../../rpc.ts";
import { ATTACH_LIMITS } from "../../service/attachments.ts";
import { fileWriteParams } from "../../service/files.ts";
import {
	commitParams,
	mergeParams,
	prParams,
	pushParams,
} from "../../service/git.ts";
import { inspectInput } from "../../service/inspector.ts";
import {
	commentParams,
	replyParams,
	resolveParams,
	reviewParams,
} from "../../service/pr-review.ts";
import { defined } from "../../service/util.ts";
import {
	ActingOptionsBody,
	AssertionOnlyBody,
	AttachmentsBody,
	actingPost,
	actingSchemaPost,
	authedGet,
	CheckpointCreateBody,
	ControlPolicyBody,
	ForkBody,
	type HttpRouteContext,
	inlineImageResponse,
	jsonBody,
	jsonObject,
	LaunchBody,
	LaunchRefsQuery,
	optionalJsonBody,
	ProfileBody,
	parse,
	Q,
	requireSession,
	ScriptRunBody,
	WhyQuery,
	who,
} from "../http-schemas.ts";

export function registerAgentRoutes(ctx: HttpRouteContext) {
	const { api, service, resolveAgentId } = ctx;
	const svc = service.app;
	api.get("/agents/:id", async (c) =>
		c.json(await svc.agent(who(c), resolveAgentId(c.req.param("id")))),
	);
	// Subagents: children of one agent, never in /agents.
	api.get("/agents/:id/subagents", async (c) => {
		service.authorize(who(c), "agents");
		return c.json(
			await service.subagents.list(
				c.req.param("id"),
				who(c),
				c.req.query("includeOlder") === "1",
			),
		);
	});
	api.get("/subagents/:id", async (c) => {
		service.authorize(who(c), "agents");
		return c.json(await service.subagents.get(c.req.param("id"), who(c)));
	});
	// Stop: interrupt the agent's current turn (the session keeps running).
	// A remote agent's Stop is a relayed ceremony: options from its home
	// node, then the assertion, which the home node verifies.
	api.post("/agents/:id/stop/options", async (c) =>
		c.json(await service.stopOptions(who(c), c.req.param("id"))),
	);
	api.post("/agents/:id/stop", async (c) => {
		const body = parse(AssertionOnlyBody, await optionalJsonBody(c));
		return c.json(
			await service.stopAgent(who(c), c.req.param("id"), body.assertion),
		);
	});
	// Attachments: the manifest is the `attachments.upload` act (one
	// proof for every file); then each file's bytes, streamed.
	api.post("/agents/:id/attachments", async (c) => {
		const body = parse(AttachmentsBody, await jsonBody(c));
		return c.json(
			await service.acting.run(
				who(c),
				"attachments.upload",
				{ agent: c.req.param("id") },
				body.manifest,
				body.assertion,
			),
		);
	});
	const parseAttachIndex = (raw: string) => {
		const index = Number(raw);
		if (!Number.isInteger(index) || index < 0 || index > 99)
			fail("bad_request", "index");
		return index;
	};
	api.get("/agents/:id/attachments/:upload/:index", async (c) => {
		c.header("Cache-Control", "no-store");
		return c.json(
			await service.attachments.progress(
				who(c),
				c.req.param("id"),
				c.req.param("upload").slice(0, 100),
				parseAttachIndex(c.req.param("index")),
			),
		);
	});
	api.put("/agents/:id/attachments/:upload/:index", async (c) => {
		const index = parseAttachIndex(c.req.param("index"));
		const offsetHeader = c.req.header("Upload-Offset");
		if (offsetHeader !== undefined && !/^\d+$/.test(offsetHeader))
			fail("bad_request", "invalid upload offset");
		const offset =
			offsetHeader === undefined ? undefined : Number(offsetHeader);
		if (offset !== undefined && !Number.isSafeInteger(offset))
			fail("bad_request", "invalid upload offset");
		const lenHeader = c.req.header("content-length");
		if (lenHeader !== undefined && !/^\d+$/.test(lenHeader))
			fail("bad_request", "invalid content-length");
		const length = lenHeader === undefined ? 0 : Number(lenHeader);
		if (length + (offset ?? 0) > ATTACH_LIMITS.fileBytes)
			fail("too_large", "the file is over 25 MB");
		return c.json(
			await service.attachments.receive(
				who(c),
				c.req.param("id"),
				c.req.param("upload").slice(0, 100),
				index,
				c.req.raw.body,
				offset,
			),
		);
	});
	// The composer's `@` menu & file viewer (same rule as the transcript).
	authedGet(ctx, "/agents/:id/files", "transcript.read", (c, id) =>
		service.files.search(id, parse(Q.files, c.req.query()).q, who(c)),
	);
	authedGet(ctx, "/agents/:id/files/tree", "transcript.read", (c, id) =>
		service.files.tree(id, parse(Q.fileTree, c.req.query()).path, who(c)),
	);
	api.get("/agents/:id/files/content", async (c) => {
		const q = parse(Q.fileContent, c.req.query());
		const id = c.req.param("id");
		service.authorize(who(c), "transcript.read", id);
		if (!q.raw)
			return c.json(
				await service.files.read(id, q.path, who(c), q.reveal === "1"),
			);
		return inlineImageResponse(
			c,
			await service.files.image(id, q.path, who(c)),
		);
	});
	actingPost(ctx, "/agents/:id/files/write", "files.write", {
		target: (c) => ({ agent: c.req.param("id") }),
		check: fileWriteParams,
	});
	// Acting ops on another machine (attachments, launch, git): its home
	// node's challenge for this exact act. The op's own route then sends
	// the assertion, which the home node verifies (src/service/acting.ts).
	api.post("/acting/options", async (c) => {
		const body = parse(ActingOptionsBody, await jsonBody(c));
		return c.json(
			await service.acting.options(
				who(c),
				body.op,
				{ agent: body.agent ?? null, machine: body.machine ?? null },
				body.params ?? null,
			),
		);
	});
	// Launch: start an agent in tmux on a machine (src/service/launch.ts).
	const launches = service.launches;
	api.post("/agents/launch", async (c) => {
		const body = parse(LaunchBody, await jsonBody(c));
		return c.json(
			await launches.launch(
				who(c),
				body.machine ?? null,
				body.params,
				body.assertion,
			),
		);
	});
	api.get("/launches/receipt", async (c) => {
		c.header("Cache-Control", "no-store");
		return c.json({
			launch: await launches.read(who(c), c.req.query("machine") ?? null, {
				op: "launch.receipt",
				nonce: c.req.query("nonce") ?? "",
			}),
		});
	});
	api.get("/launches/:id{.+}", async (c) => {
		const id = c.req.param("id");
		const held = launches.get(id);
		if (held && !held.reconnecting) return c.json(held);
		const slash = id.indexOf("/");
		if (slash < 0) fail("not_found", `no launch ${id}`);
		return c.json(
			await launches.read(who(c), id.slice(0, slash), {
				op: "launch.status",
				id: id.slice(slash + 1),
			}),
		);
	});
	api.get("/machines/:m/projects", async (c) =>
		c.json(
			await launches.read(who(c), c.req.param("m"), { op: "launch.options" }),
		),
	);
	api.get("/launch/env-files", async (c) => {
		const cwd = c.req.query("cwd") ?? "";
		return c.json({
			envFiles: await service.launchEnvFiles(cwd, who(c)),
		});
	});
	api.get("/profiles", (c) => {
		service.authorize(who(c), "profiles.list");
		return c.json({ items: service.store.listProfiles() });
	});
	const upsertProfileBody = (
		body: z.infer<typeof ProfileBody>,
		id = body.id,
	) => ({
		...defined({ id }),
		name: body.name,
		harness: body.harness ?? null,
		model: body.model ?? null,
		effort: body.effort ?? null,
		mode: body.mode ?? null,
		worktree: body.worktree ?? false,
		copyEnv: body.copyEnv ?? true,
		tags: body.tags ?? [],
		promptPrefix: body.promptPrefix ?? null,
		setupCmd: body.setupCmd ?? null,
	});
	api.post("/profiles", async (c) => {
		service.authorize(who(c), "profiles.save");
		const body = parse(ProfileBody, await jsonBody(c));
		return c.json({
			profile: service.store.upsertProfile(upsertProfileBody(body)),
		});
	});
	api.patch("/profiles/:id", async (c) => {
		service.authorize(who(c), "profiles.save");
		const id = c.req.param("id");
		if (!service.store.getProfile(id)) fail("not_found", `No profile ${id}`);
		const body = parse(ProfileBody, await jsonBody(c));
		return c.json({
			profile: service.store.upsertProfile(upsertProfileBody(body, id)),
		});
	});
	api.delete("/profiles/:id", (c) => {
		service.authorize(who(c), "profiles.delete");
		const deleted = service.store.deleteProfile(c.req.param("id"));
		if (!deleted) fail("not_found", "No such profile");
		return c.json({ ok: true });
	});
	api.get("/settings/control-policy", (c) => {
		service.authorize(who(c), "settings.control_policy");
		return c.json({
			policy: service.store.getAgentControlPolicy(),
		});
	});
	api.put("/settings/control-policy", async (c) => {
		service.authorize(who(c), "settings.control_policy");
		requireSession(c);
		const body = parse(ControlPolicyBody, await jsonBody(c));
		service.store.setAgentControlPolicy(body.policy);
		return c.json({ policy: body.policy });
	});
	api.get("/machines/:m/refs", async (c) => {
		const q = parse(LaunchRefsQuery, c.req.query());
		return c.json(
			await launches.read(who(c), c.req.param("m"), {
				op: "launch.refs",
				cwd: q.cwd,
			}),
		);
	});
	// History newest first; `cursor` from the last page, null once the start is reached.
	// Subscribe (`session`) before paging; merge by event id. `stream`
	// subscribes that event stream here, before the page is read.
	api.get("/agents/:id/transcript", async (c) => {
		const q = parse(Q.transcript, c.req.query());
		const id = c.req.param("id");
		service.authorize(who(c), "transcript.read", id);
		if (q.stream && !q.cursor) {
			service.authorize(who(c), "subscribe");
			ctx.hub.watchSession(q.stream, who(c).login, id);
		}
		return c.json(await service.transcripts.page(id, q.cursor ?? null, who(c)));
	});
	// Image bytes by the `images[].url` of a transcript event. Immutable by id.
	api.get("/agents/:id/transcript/images/:imageId", async (c) => {
		const id = c.req.param("id");
		service.authorize(who(c), "transcript.read", id);
		const image = await service.transcripts.image(
			id,
			c.req.param("imageId"),
			who(c),
		);
		return inlineImageResponse(c, image, "private, max-age=3600");
	});
	authedGet(ctx, "/agents/:id/changes", "transcript.read", (c, id) => {
		const q = parse(Q.changes, c.req.query());
		return service.changes.summary(id, q.mode, who(c), "user", q.cursor);
	});
	authedGet(ctx, "/agents/:id/inspect", "agents.inspect", (c, id) => {
		const q = c.req.query();
		if (q.view === "files")
			fail(
				"bad_request",
				"view=files writes files on this machine for an agent; read the transcript and changes in the app",
			);
		return service.inspector.inspect(
			who(c),
			id,
			inspectInput({
				view: q.view,
				...defined({ turns: q.turns || undefined }),
				since: q.since,
				refresh: q.refresh === "1",
				note: q.note,
			}),
		);
	});
	authedGet(ctx, "/agents/:id/changes/file", "transcript.read", (c, id) => {
		const q = parse(Q.changeFile, c.req.query());
		return service.changes.file(id, q.mode, q.path, who(c), q.cursor);
	});
	authedGet(ctx, "/agents/:id/git/status", "transcript.read", (c, id) =>
		service.git.status(id, who(c)),
	);
	authedGet(ctx, "/agents/:id/git/pr", "transcript.read", (c, id) =>
		service.git.pr(id, who(c)),
	);
	authedGet(ctx, "/agents/:id/modes", "transcript.read", (c, id) =>
		service.controls.modes(id, who(c)),
	);
	authedGet(ctx, "/agents/:id/commands", "transcript.read", (c, id) =>
		service.controls.commands(id, who(c)),
	);
	for (const [path, op, key] of [
		["mode", "agents.mode", "mode"],
		["command", "agents.command", "line"],
		["controls/plan", "agents.plan", "planId"],
	] as const)
		actingPost(ctx, `/agents/:id/${path}`, op, {
			target: (c) => ({ agent: c.req.param("id") }),
			params: (_c, rest) => {
				const value = rest[key];
				if (typeof value !== "string" || value.length > 4000)
					fail("bad_request", `${key} must be a string`);
				// Only the one field goes on: a remote proof covers exactly it.
				return { [key]: value };
			},
		});
	api.post("/agents/:id/yolo", async (c) => {
		const { enabled, assertion } = await jsonObject(c);
		if (typeof enabled !== "boolean")
			fail("bad_request", "enabled must be a boolean");
		const rawId = c.req.param("id");
		const localId = resolveAgentId(rawId);
		if (!enabled && !localId.includes("/")) {
			const actor = who(c);
			service.authorize(actor, "transcript.read", localId);
			return c.json(service.approvals.setYolo(localId, false, actor));
		}
		return c.json(
			await service.acting.run(
				who(c),
				"agents.yolo",
				{ agent: rawId },
				{ enabled },
				assertion,
			),
		);
	});
	api.get("/agents/:id/scripts", async (c) =>
		c.json(await service.agentScripts(c.req.param("id"), who(c))),
	);
	const agentTarget = (c: { req: { param(k: string): string } }) => ({
		agent: c.req.param("id"),
	});
	actingSchemaPost(
		ctx,
		"/agents/:id/scripts/run",
		"scripts.run",
		ScriptRunBody,
		{ target: agentTarget, params: (_c, p) => ({ scriptId: p.scriptId }) },
	);
	actingSchemaPost(ctx, "/agents/:id/fork", "agents.fork", ForkBody, {
		target: agentTarget,
	});
	actingSchemaPost(
		ctx,
		"/agents/:id/archive",
		"agents.archive",
		AssertionOnlyBody,
		{
			optional: true,
			target: agentTarget,
			params: () => ({ unarchive: false }),
		},
	);
	actingSchemaPost(
		ctx,
		"/agents/:id/unarchive",
		"agents.archive",
		AssertionOnlyBody,
		{
			optional: true,
			target: agentTarget,
			params: () => ({ unarchive: true }),
		},
	);
	api.get("/agents/:id/checkpoints", (c) =>
		c.json(service.agentCheckpoints(c.req.param("id"), who(c))),
	);
	actingSchemaPost(
		ctx,
		"/agents/:id/checkpoints",
		"checkpoints.create",
		CheckpointCreateBody,
		{ optional: true, target: agentTarget },
	);
	actingSchemaPost(
		ctx,
		"/agents/:id/checkpoints/:cpId/restore",
		"checkpoints.restore",
		AssertionOnlyBody,
		{
			optional: true,
			target: agentTarget,
			params: (c) => ({ ref: c.req.param("cpId") }),
		},
	);
	api.get("/agents/:id/commits", (c) =>
		c.json(service.agentCommits(c.req.param("id"), who(c))),
	);
	api.get("/git/why", async (c) => {
		const q = parse(WhyQuery, c.req.query());
		return c.json(await service.gitWhy(q.sha, q.repoRoot, who(c)));
	});
	api.get("/fleet", async (c) => c.json(await service.fleetStatus(who(c))));
	authedGet(ctx, "/agents/:id/issue", "transcript.read", (c, id) =>
		service.issues.details(id, who(c)),
	);
	authedGet(ctx, "/agents/:id/git/review", "transcript.read", (c, id) =>
		service.prReview.review(id, who(c)),
	);
	authedGet(ctx, "/agents/:id/git/review/file", "transcript.read", (c, id) =>
		service.prReview.file(
			id,
			parse(z.object({ path: z.string().min(1).max(4096) }), c.req.query())
				.path,
			who(c),
		),
	);
	for (const [path, op, check] of [
		["commit", "git.commit", commitParams],
		["push", "git.push", pushParams],
		["pr", "git.pr", prParams],
		["merge", "git.merge", mergeParams],
		["comment", "git.comment", commentParams],
		["reply", "git.reply", replyParams],
		["resolve", "git.resolve", resolveParams],
		["review", "git.review", reviewParams],
	] as const)
		actingPost(ctx, `/agents/:id/git/${path}`, op, {
			target: (c) => ({ agent: c.req.param("id") }),
			check,
		});
	api.post("/agents/:id/git/suggest", async (c) => {
		const id = c.req.param("id");
		service.authorize(who(c), "transcript.read", id);
		const body = parse(
			z.object({
				kind: z.enum(["commit", "pr"]),
				files: z.array(z.string().max(4096)).max(500).optional(),
			}),
			await jsonBody(c),
		);
		return c.json(await service.suggestGit(who(c), id, body));
	});
	// The queue strip (src/service/queue.ts).
	api.get("/agents/:id/queue", async (c) =>
		c.json(await service.queue.list(who(c), c.req.param("id"))),
	);
	for (const action of ["withdraw", "promote", "edit"] as const)
		api.post(`/agents/:id/queue/:messageId/${action}`, async (c) => {
			const { assertion, body } = await jsonObject(c);
			if (body !== undefined && typeof body !== "string")
				fail("bad_request", "`body` must be a string");
			if (
				/^Bearer\s+\S+$/i.test(c.req.header("authorization") ?? "") &&
				!c.get("session")
			)
				requireSession(c);
			return c.json(
				await service.queue.act(
					who(c),
					c.req.param("id"),
					c.req.param("messageId"),
					action,
					defined({
						body: body as string | undefined,
						assertion,
					}),
				),
			);
		});
}
