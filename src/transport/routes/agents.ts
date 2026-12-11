import { z } from "zod";
import { RpcError } from "../../rpc.ts";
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
import {
	ActingOptionsBody,
	AssertionOnlyBody,
	AttachmentsBody,
	CheckpointCreateBody,
	ControlPolicyBody,
	ForkBody,
	type HttpRouteContext,
	jsonBody,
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
	api.get("/agents/:id/attachments/:upload/:index", async (c) => {
		c.header("Cache-Control", "no-store");
		const index = Number(c.req.param("index"));
		if (!Number.isInteger(index) || index < 0 || index > 99)
			throw new RpcError("bad_request", "index");
		return c.json(
			await service.attachments.progress(
				who(c),
				c.req.param("id"),
				c.req.param("upload").slice(0, 100),
				index,
			),
		);
	});
	api.put("/agents/:id/attachments/:upload/:index", async (c) => {
		const index = Number(c.req.param("index"));
		if (!Number.isInteger(index) || index < 0 || index > 99)
			throw new RpcError("bad_request", "index");
		const offsetHeader = c.req.header("Upload-Offset");
		if (offsetHeader !== undefined && !/^\d+$/.test(offsetHeader))
			throw new RpcError("bad_request", "invalid upload offset");
		const offset =
			offsetHeader === undefined ? undefined : Number(offsetHeader);
		if (offset !== undefined && !Number.isSafeInteger(offset))
			throw new RpcError("bad_request", "invalid upload offset");
		const lenHeader = c.req.header("content-length");
		if (lenHeader !== undefined && !/^\d+$/.test(lenHeader))
			throw new RpcError("bad_request", "invalid content-length");
		const length = lenHeader === undefined ? 0 : Number(lenHeader);
		if (length + (offset ?? 0) > ATTACH_LIMITS.fileBytes)
			throw new RpcError("too_large", "the file is over 25 MB");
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
	// The composer's `@` menu: files in the agent's folder (same rule as its transcript).
	api.get("/agents/:id/files", async (c) => {
		const q = parse(Q.files, c.req.query());
		const id = c.req.param("id");
		service.authorize(who(c), "transcript.read", id);
		return c.json(await service.files.search(id, q.q, who(c)));
	});
	// The file viewer: one folder, one file (same rule as the transcript).
	api.get("/agents/:id/files/tree", async (c) => {
		const q = parse(Q.fileTree, c.req.query());
		const id = c.req.param("id");
		service.authorize(who(c), "transcript.read", id);
		return c.json(await service.files.tree(id, q.path, who(c)));
	});
	// `raw=1`: an image file's bytes, served like transcript images.
	// `reveal=1`: a secret-looking file's text (the operator tapped Show).
	api.get("/agents/:id/files/content", async (c) => {
		const q = parse(Q.fileContent, c.req.query());
		const id = c.req.param("id");
		service.authorize(who(c), "transcript.read", id);
		if (!q.raw)
			return c.json(
				await service.files.read(id, q.path, who(c), q.reveal === "1"),
			);
		const image = await service.files.image(id, q.path, who(c));
		return c.body(new Uint8Array(image.data), 200, {
			"Content-Type": image.mediaType,
			"Content-Disposition": "inline",
			"X-Content-Type-Options": "nosniff",
			// Never active content, even if opened directly.
			"Content-Security-Policy": "sandbox; default-src 'none'",
		});
	});
	api.post("/agents/:id/files/write", async (c) => {
		const raw = await jsonBody(c);
		if (!raw || typeof raw !== "object" || Array.isArray(raw))
			throw new RpcError("bad_request", "the body must be an object");
		const { assertion, ...params } = raw as Record<string, unknown>;
		fileWriteParams(params);
		return c.json(
			await service.acting.run(
				who(c),
				"files.write",
				{ agent: c.req.param("id") },
				params,
				assertion,
			),
		);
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
		if (slash < 0) throw new RpcError("not_found", `no launch ${id}`);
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
	api.post("/profiles", async (c) => {
		service.authorize(who(c), "profiles.save");
		const body = parse(ProfileBody, await jsonBody(c));
		return c.json({
			profile: service.store.upsertProfile({
				...(body.id ? { id: body.id } : {}),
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
			}),
		});
	});
	api.patch("/profiles/:id", async (c) => {
		service.authorize(who(c), "profiles.save");
		const id = c.req.param("id");
		if (!service.store.getProfile(id))
			throw new RpcError("not_found", `No profile ${id}`);
		const body = parse(ProfileBody, await jsonBody(c));
		return c.json({
			profile: service.store.upsertProfile({
				id,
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
			}),
		});
	});
	api.delete("/profiles/:id", (c) => {
		service.authorize(who(c), "profiles.delete");
		const deleted = service.store.deleteProfile(c.req.param("id"));
		if (!deleted) throw new RpcError("not_found", "No such profile");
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
		c.set("cacheControl", "private, max-age=3600");
		return c.body(new Uint8Array(image.data), 200, {
			"Content-Type": image.mediaType,
			"Content-Disposition": "inline",
			"X-Content-Type-Options": "nosniff",
			// Never active content, even if opened directly.
			"Content-Security-Policy": "sandbox; default-src 'none'",
		});
	});
	// What the agent's git worktree has dirty (same rule as its transcript).
	api.get("/agents/:id/changes", async (c) => {
		const q = parse(Q.changes, c.req.query());
		const id = c.req.param("id");
		service.authorize(who(c), "transcript.read", id);
		return c.json(
			await service.changes.summary(id, q.mode, who(c), "user", q.cursor),
		);
	});
	// `inspect_agent` for the app: one size-capped view of any agent's work.
	api.get("/agents/:id/inspect", async (c) => {
		const id = c.req.param("id");
		service.authorize(who(c), "agents.inspect", id);
		const q = c.req.query();
		if (q.view === "files")
			throw new RpcError(
				"bad_request",
				"view=files writes files on this machine for an agent; read the transcript and changes in the app",
			);
		return c.json(
			await service.inspector.inspect(
				who(c),
				id,
				inspectInput({
					view: q.view,
					...(q.turns ? { turns: q.turns } : {}),
					since: q.since,
					refresh: q.refresh === "1",
					note: q.note,
				}),
			),
		);
	});
	// One changed file's unified diff; only paths the summary lists.
	api.get("/agents/:id/changes/file", async (c) => {
		const q = parse(Q.changeFile, c.req.query());
		const id = c.req.param("id");
		service.authorize(who(c), "transcript.read", id);
		return c.json(
			await service.changes.file(id, q.mode, q.path, who(c), q.cursor),
		);
	});
	// Git actions on the agent's worktree (src/service/git.ts). Reads
	// follow the diff viewer's rule; commit, push and PR are acting ops.
	api.get("/agents/:id/git/status", async (c) => {
		const id = c.req.param("id");
		service.authorize(who(c), "transcript.read", id);
		return c.json(await service.git.status(id, who(c)));
	});
	api.get("/agents/:id/git/pr", async (c) => {
		const id = c.req.param("id");
		service.authorize(who(c), "transcript.read", id);
		return c.json(await service.git.pr(id, who(c)));
	});
	// Modes and slash commands (src/service/controls.ts): reads follow the
	// transcript's rule; switching and running are acting ops.
	api.get("/agents/:id/modes", async (c) => {
		const id = c.req.param("id");
		service.authorize(who(c), "transcript.read", id);
		return c.json(await service.controls.modes(id, who(c)));
	});
	api.get("/agents/:id/commands", async (c) => {
		const id = c.req.param("id");
		service.authorize(who(c), "transcript.read", id);
		return c.json(await service.controls.commands(id, who(c)));
	});
	for (const [path, op, key] of [
		["mode", "agents.mode", "mode"],
		["command", "agents.command", "line"],
		["controls/plan", "agents.plan", "planId"],
	] as const)
		api.post(`/agents/:id/${path}`, async (c) => {
			const raw = await jsonBody(c);
			if (!raw || typeof raw !== "object" || Array.isArray(raw))
				throw new RpcError("bad_request", "the body must be an object");
			const { assertion, ...rest } = raw as Record<string, unknown>;
			const value = rest[key];
			if (typeof value !== "string" || value.length > 4000)
				throw new RpcError("bad_request", `${key} must be a string`);
			// Only the one field goes on: a remote proof covers exactly it.
			return c.json(
				await service.acting.run(
					who(c),
					op,
					{ agent: c.req.param("id") },
					{ [key]: value },
					assertion,
				),
			);
		});
	api.post("/agents/:id/yolo", async (c) => {
		const raw = await jsonBody(c);
		if (!raw || typeof raw !== "object" || Array.isArray(raw))
			throw new RpcError("bad_request", "the body must be an object");
		const { enabled, assertion } = raw as Record<string, unknown>;
		if (typeof enabled !== "boolean")
			throw new RpcError("bad_request", "enabled must be a boolean");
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
	api.post("/agents/:id/scripts/run", async (c) => {
		const body = parse(ScriptRunBody, await jsonBody(c));
		return c.json(
			await service.acting.run(
				who(c),
				"scripts.run",
				{ agent: c.req.param("id") },
				{ scriptId: body.scriptId },
				body.assertion,
			),
		);
	});
	api.post("/agents/:id/fork", async (c) => {
		const body = parse(ForkBody, await jsonBody(c));
		const { assertion, ...params } = body;
		return c.json(
			await service.acting.run(
				who(c),
				"agents.fork",
				{ agent: c.req.param("id") },
				params,
				assertion,
			),
		);
	});
	api.post("/agents/:id/archive", async (c) => {
		const body = parse(AssertionOnlyBody, await optionalJsonBody(c));
		return c.json(
			await service.acting.run(
				who(c),
				"agents.archive",
				{ agent: c.req.param("id") },
				{ unarchive: false },
				body.assertion,
			),
		);
	});
	api.post("/agents/:id/unarchive", async (c) => {
		const body = parse(AssertionOnlyBody, await optionalJsonBody(c));
		return c.json(
			await service.acting.run(
				who(c),
				"agents.archive",
				{ agent: c.req.param("id") },
				{ unarchive: true },
				body.assertion,
			),
		);
	});
	api.get("/agents/:id/checkpoints", (c) =>
		c.json(service.agentCheckpoints(c.req.param("id"), who(c))),
	);
	api.post("/agents/:id/checkpoints", async (c) => {
		const body = parse(CheckpointCreateBody, await optionalJsonBody(c));
		const { assertion, ...params } = body;
		return c.json(
			await service.acting.run(
				who(c),
				"checkpoints.create",
				{ agent: c.req.param("id") },
				params,
				assertion,
			),
		);
	});
	api.post("/agents/:id/checkpoints/:cpId/restore", async (c) => {
		const body = parse(AssertionOnlyBody, await optionalJsonBody(c));
		return c.json(
			await service.acting.run(
				who(c),
				"checkpoints.restore",
				{ agent: c.req.param("id") },
				{ ref: c.req.param("cpId") },
				body.assertion,
			),
		);
	});
	api.get("/agents/:id/commits", (c) =>
		c.json(service.agentCommits(c.req.param("id"), who(c))),
	);
	api.get("/git/why", async (c) => {
		const q = parse(WhyQuery, c.req.query());
		return c.json(await service.gitWhy(q.sha, q.repoRoot, who(c)));
	});
	api.get("/fleet", async (c) => c.json(await service.fleetStatus(who(c))));
	api.get("/agents/:id/issue", async (c) => {
		const id = c.req.param("id");
		service.authorize(who(c), "transcript.read", id);
		return c.json(await service.issues.details(id, who(c)));
	});
	for (const [path, op, check] of [
		["commit", "git.commit", commitParams],
		["push", "git.push", pushParams],
		["pr", "git.pr", prParams],
		["merge", "git.merge", mergeParams],
	] as const)
		api.post(`/agents/:id/git/${path}`, async (c) => {
			const raw = await jsonBody(c);
			if (!raw || typeof raw !== "object" || Array.isArray(raw))
				throw new RpcError("bad_request", "the body must be an object");
			// The params go on exactly as sent: a remote proof covers them.
			const { assertion, ...params } = raw as Record<string, unknown>;
			check(params);
			return c.json(
				await service.acting.run(
					who(c),
					op,
					{ agent: c.req.param("id") },
					params,
					assertion,
				),
			);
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
	// PR review (src/service/pr-review.ts): reads follow the diff viewer's
	// rule; a line comment, reply, resolve and review are acting ops.
	api.get("/agents/:id/git/review", async (c) => {
		const id = c.req.param("id");
		service.authorize(who(c), "transcript.read", id);
		return c.json(await service.prReview.review(id, who(c)));
	});
	api.get("/agents/:id/git/review/file", async (c) => {
		const q = parse(
			z.object({ path: z.string().min(1).max(4096) }),
			c.req.query(),
		);
		const id = c.req.param("id");
		service.authorize(who(c), "transcript.read", id);
		return c.json(await service.prReview.file(id, q.path, who(c)));
	});
	for (const [path, op, check] of [
		["comment", "git.comment", commentParams],
		["reply", "git.reply", replyParams],
		["resolve", "git.resolve", resolveParams],
		["review", "git.review", reviewParams],
	] as const)
		api.post(`/agents/:id/git/${path}`, async (c) => {
			const raw = await jsonBody(c);
			if (!raw || typeof raw !== "object" || Array.isArray(raw))
				throw new RpcError("bad_request", "the body must be an object");
			// The params go on exactly as sent: a remote proof covers them.
			const { assertion, ...params } = raw as Record<string, unknown>;
			check(params);
			return c.json(
				await service.acting.run(
					who(c),
					op,
					{ agent: c.req.param("id") },
					params,
					assertion,
				),
			);
		});
	// The queue strip (src/service/queue.ts): what has not reached an agent's
	// conversation yet. The operator's own messages act as a send does;
	// anyone else's are acting ops (Prove Human, or the home node's check).
	api.get("/agents/:id/queue", async (c) =>
		c.json(await service.queue.list(who(c), c.req.param("id"))),
	);
	for (const action of ["withdraw", "promote", "edit"] as const)
		api.post(`/agents/:id/queue/:messageId/${action}`, async (c) => {
			const raw = await jsonBody(c);
			if (!raw || typeof raw !== "object" || Array.isArray(raw))
				throw new RpcError("bad_request", "the body must be an object");
			const { assertion, body } = raw as Record<string, unknown>;
			if (body !== undefined && typeof body !== "string")
				throw new RpcError("bad_request", "`body` must be a string");
			// As for a send: a session this daemon no longer knows is refused.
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
					{
						...(body !== undefined ? { body } : {}),
						...(assertion !== undefined ? { assertion } : {}),
					},
				),
			);
		});
}
