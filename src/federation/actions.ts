import type { ApprovalDecision } from "../http/wire.ts";
import { RpcError } from "../rpc.ts";
import type { RelayedAct } from "../service/acting.ts";
import { ATTACH_LIMITS } from "../service/attachments.ts";
import { authorize } from "../service/authorize.ts";
import type { Principal } from "../service/caller.ts";
import { principalLabel } from "../service/caller.ts";
import type { PulsarService } from "../service/index.ts";
import { inspectInput } from "../service/inspector.ts";
import type { LaunchRead } from "../service/launch.ts";
import { isLocalSubagentId } from "../service/pool.ts";
import { USAGE_PERIODS } from "../usage/index.ts";
import { clean, type FedAction, type FrameResult } from "./protocol.ts";
import type { Peer } from "./state.ts";

export interface FedActionsCtx {
	service: PulsarService;
	rpFor(link: Peer): { rpId: string; origins: string[] };
	hasStopTarget(id: string): Promise<boolean>;
	pluginAction?(
		op: string,
		peerMachineId: string,
		user: Principal,
		params: Record<string, unknown>,
	): Promise<FrameResult | null>;
}

export function fail(code: string, message: string, said = false): FrameResult {
	return said
		? { ok: false, code, message, said: true }
		: { ok: false, code, message };
}

/** True when the error text is a sentence written for the person. */
export function isSaid(error: { data?: unknown }): boolean {
	return (error.data as { said?: unknown } | undefined)?.said === true;
}

type OpHandlers = {
	[K in FedAction["op"]]: (
		ctx: FedActionsCtx,
		user: Principal,
		link: Peer,
		action: Extract<FedAction, { op: K }>,
	) => Promise<FrameResult> | FrameResult;
};

const isLocalTarget = (agent: unknown): agent is string =>
	typeof agent === "string" &&
	(isLocalSubagentId(agent) || !agent.includes("/"));

const isLocalConversation = (agent: unknown): agent is string =>
	typeof agent === "string" &&
	Boolean(agent) &&
	agent.length <= 512 &&
	!agent.includes("/");

function requireTranscriptTarget(user: Principal, agent: unknown): string {
	authorize(
		user,
		"transcript.read",
		typeof agent === "string" ? agent : undefined,
	);
	if (!isLocalTarget(agent))
		throw new RpcError("not_found", `no agent ${String(agent)}`);
	return agent;
}

function requireRegistered(
	ctx: FedActionsCtx,
	user: Principal,
	agent: unknown,
	allowSubagent = false,
): string {
	const id = String(agent);
	authorize(user, "transcript.read", id);
	if (
		!ctx.service.registry.get(id) &&
		!(allowSubagent && isLocalSubagentId(id))
	)
		throw new RpcError("not_found", `no agent ${id}`);
	return id;
}

function requireHuman(
	user: Principal,
	message: string,
): Extract<Principal, { kind: "human" }> {
	if (user.kind !== "human") throw new RpcError("forbidden", message);
	return user;
}

function requireTerminalUser(
	user: Principal,
	verb: string,
): Extract<Principal, { kind: "human" }> {
	authorize(user, "terminal.io");
	return requireHuman(user, `Only the operator ${verb} terminals.`);
}

async function requireStopTarget(
	ctx: FedActionsCtx,
	user: Principal,
	agent: unknown,
): Promise<{ human: Extract<Principal, { kind: "human" }>; agent: string }> {
	const human = requireHuman(
		user,
		"only the human operator stops agents on other machines",
	);
	const id = String(agent);
	if (!(await ctx.hasStopTarget(id)))
		throw new RpcError("not_found", `no agent ${id}`);
	return { human, agent: id };
}

function attachmentTarget(
	user: Principal,
	action: { agent: unknown; upload: unknown; index: unknown },
) {
	return {
		login: requireHuman(
			user,
			"only the human operator attaches files on other machines",
		).login,
		agent: String(action.agent),
		upload: String(action.upload).slice(0, 100),
		index: Number(action.index),
	};
}

function terminalTarget(user: Principal, verb: string, termId: unknown) {
	return {
		id: clean(String(termId), 120),
		login: requireTerminalUser(user, verb).login,
	};
}

const changeArgs = (
	ctx: FedActionsCtx,
	user: Principal,
	action: { agent: unknown; mode?: unknown },
) => ({
	agent: requireRegistered(ctx, user, action.agent, true),
	mode: (action.mode === "base" ? "base" : "worktree") as "base" | "worktree",
});

function checkApproval(id: unknown, decision: unknown): ApprovalDecision {
	if (String(id).includes("/"))
		throw new RpcError("not_found", "no such approval here");
	if (
		decision !== "allow-once" &&
		decision !== "allow-session" &&
		decision !== "deny" &&
		decision !== "answer"
	)
		throw new RpcError(
			"bad_request",
			"decision: allow-once, allow-session, deny or answer",
		);
	return decision;
}

async function handleLaunch(
	ctx: FedActionsCtx,
	user: Principal,
	_link: Peer,
	action: Extract<
		FedAction,
		{
			op: "launch.status" | "launch.receipt" | "launch.options" | "launch.refs";
		}
	>,
): Promise<FrameResult> {
	return {
		ok: true,
		result: await ctx.service.launches.readHere(user, {
			op: action.op,
			id: String((action as { id?: unknown }).id ?? ""),
			nonce: String((action as { nonce?: unknown }).nonce ?? "").slice(0, 65),
			cwd: String((action as { cwd?: unknown }).cwd ?? ""),
		} as LaunchRead),
	};
}

const ok = <T extends object>(fields?: T): FrameResult => ({
	ok: true,
	...fields,
});

const HANDLERS: OpHandlers = {
	"sessions.saved": async (ctx, user, _link, action) => {
		authorize(user, "agents");
		if (typeof action.q !== "string" || action.q.length > 200)
			return fail("bad_request", "Invalid saved conversation query");
		return ok(await ctx.service.app.discoverSavedSessions(user, action.q));
	},
	"sessions.detail": async (ctx, user, _link, action) => {
		authorize(user, "agents");
		if (!isLocalConversation(action.agent))
			return fail("bad_request", "Expected a local conversation ID");
		return ok({ row: await ctx.service.app.agent(user, action.agent) });
	},
	"transcript.page": async (ctx, user, _link, action) =>
		ok({
			page: await ctx.service.transcripts.page(
				requireTranscriptTarget(user, action.agent),
				typeof action.cursor === "string" ? action.cursor : null,
			),
		}),
	"transcript.image": async (ctx, user, _link, action) => {
		const image = await ctx.service.transcripts.image(
			requireTranscriptTarget(user, action.agent),
			String(action.imageId),
		);
		return ok({
			mediaType: image.mediaType,
			data: image.data.toString("base64"),
		});
	},
	"subagents.list": async (ctx, user, _link, action) => {
		const agent = action.agent;
		authorize(user, "agents");
		if (!isLocalConversation(agent))
			return fail("not_found", `no local agent ${agent}`);
		if (action.key !== undefined) {
			if (
				typeof action.key !== "string" ||
				!/^[a-zA-Z0-9_.:-]{1,200}$/.test(action.key)
			)
				return fail("bad_request", "Invalid child key");
			const row = await ctx.service.subagents.readRow(
				`${agent}/sub:${action.key}`,
			);
			return ok({
				list: {
					agentId: agent,
					items: row ? [row] : [],
					total: row ? 1 : 0,
					running: row?.state === "running" ? 1 : 0,
				},
			});
		}
		return ok({
			list: await ctx.service.subagents.list(
				agent,
				undefined,
				action.includeOlder === true,
			),
		});
	},
	"agents.inspect": async (ctx, user, _link, action) => {
		const agent = String(action.agent);
		authorize(user, "agents.inspect", agent);
		if (!isLocalTarget(agent)) return fail("not_found", `no agent ${agent}`);
		const input =
			action.input && typeof action.input === "object" ? action.input : {};
		return ok(
			await ctx.service.inspector.forPeer(user, agent, inspectInput(input)),
		);
	},
	"agents.inspect.part": async (ctx, user, _link, action) => {
		const agent = String(action.agent);
		authorize(user, "agents.inspect", agent);
		if (!isLocalTarget(agent)) return fail("not_found", `no agent ${agent}`);
		return ok(
			await ctx.service.inspector.part(
				String(action.token).slice(0, 64),
				String(action.name),
				Number(action.offset),
			),
		);
	},
	"changes.summary": async (ctx, user, _link, action) => {
		const { agent, mode } = changeArgs(ctx, user, action);
		return ok({
			summary: await ctx.service.changes.summary(
				agent,
				mode,
				undefined,
				"user",
				action.cursor,
			),
		});
	},
	"changes.file": async (ctx, user, _link, action) => {
		const { agent, mode } = changeArgs(ctx, user, action);
		return ok({
			diff: await ctx.service.changes.file(
				agent,
				mode,
				String(action.path).slice(0, 4096),
				undefined,
				action.cursor,
			),
		});
	},
	"attachments.forward": async (ctx, user, _link, action) => {
		const human = requireHuman(
			user,
			"Only the operator can forward attachments",
		);
		if (typeof action.agent !== "string" || typeof action.child !== "string")
			throw new RpcError(
				"bad_request",
				"Expected exact local parent and child IDs",
			);
		return ok({
			lines: await ctx.service.attachments.forwardLines(
				human.login,
				action.agent,
				action.child,
				action.refs,
				action.session,
			),
		});
	},
	"attachments.progress": async (ctx, user, _link, action) => {
		const t = attachmentTarget(user, action);
		return ok(
			await ctx.service.attachments.localProgress(
				t.login,
				t.agent,
				t.upload,
				t.index,
			),
		);
	},
	"attachments.chunk": async (ctx, user, _link, action) => {
		const t = attachmentTarget(user, action);
		const data = Buffer.from(String(action.data ?? ""), "base64");
		if (data.length > ATTACH_LIMITS.chunkBytes)
			throw new RpcError("too_large", "chunk over 1 MB");
		return ok(
			await ctx.service.attachments.write(
				t.login,
				t.agent,
				t.upload,
				t.index,
				Number(action.offset),
				data,
				action.resume === true,
			),
		);
	},
	"files.search": async (ctx, user, _link, action) =>
		ok({
			files: await ctx.service.files.search(
				requireTranscriptTarget(user, action.agent),
				String(action.q ?? "").slice(0, 200),
			),
		}),
	"files.tree": async (ctx, user, _link, action) =>
		ok({
			tree: await ctx.service.files.tree(
				requireTranscriptTarget(user, action.agent),
				String(action.path ?? "").slice(0, 4096),
			),
		}),
	"files.read": async (ctx, user, _link, action) => {
		const agent = requireTranscriptTarget(user, action.agent);
		const path = String(action.path ?? "").slice(0, 4096);
		if (!action.raw)
			return ok({
				content: await ctx.service.files.read(
					agent,
					path,
					undefined,
					action.reveal === true,
				),
			});
		const image = await ctx.service.files.image(agent, path);
		return ok({
			mediaType: image.mediaType,
			data: image.data.toString("base64"),
		});
	},
	"controls.read": async (ctx, user, _link, action) => {
		const cmd = action.what === "commands";
		const agent = requireRegistered(ctx, user, action.agent, cmd);
		return ok(
			cmd
				? { commands: await ctx.service.controls.commands(agent) }
				: { modes: await ctx.service.controls.modes(agent) },
		);
	},
	"git.read": async (ctx, user, _link, action) => {
		const agent = requireRegistered(ctx, user, action.agent);
		return ok(
			action.what === "pr"
				? { pr: await ctx.service.git.pr(agent) }
				: { status: await ctx.service.git.status(agent) },
		);
	},
	"issue.read": async (ctx, user, _link, action) =>
		ok({
			issue: await ctx.service.issues.details(
				requireRegistered(ctx, user, action.agent),
			),
		}),
	"git.review": async (ctx, user, _link, action) => {
		const agent = requireRegistered(ctx, user, action.agent);
		return ok(
			typeof action.path === "string"
				? {
						patch: await ctx.service.prReview.file(
							agent,
							action.path.slice(0, 4096),
						),
					}
				: { review: await ctx.service.prReview.review(agent) },
		);
	},
	"stop.options": async (ctx, user, link, action) => {
		const { human, agent } = await requireStopTarget(ctx, user, action.agent);
		return ok({
			options: await ctx.service.approvals.passkeys.stopOptions(
				human.login,
				ctx.rpFor(link),
				agent,
				`node:${link.node.nodeId}`,
			),
		});
	},
	stop: async (ctx, user, link, action) => {
		const { human, agent } = await requireStopTarget(ctx, user, action.agent);
		const signer = await ctx.service.approvals.passkeys.verifyStop(
			human.login,
			ctx.rpFor(link),
			agent,
			action.assertion,
		);
		const result = await ctx.service.stopAgent(
			{ ...human, verified: true },
			agent,
		);
		ctx.service.store.audit({
			at: Date.now(),
			principal: principalLabel(user),
			op: "stop.relayed",
			target: agent,
			detail: JSON.stringify({ device: signer.device, via: link.name }),
			ok: true,
		});
		return ok({ result });
	},
	"queue.list": async (ctx, user, _link, action) =>
		ok({
			items: (await ctx.service.queue.list(user, String(action.agent))).items,
		}),
	"queue.act": async (ctx, user, _link, action) => {
		const verb = action.action;
		if (verb !== "withdraw" && verb !== "promote" && verb !== "edit")
			return fail("bad_request", "unknown queue action");
		return ok({
			receipt: await ctx.service.queue.relayed(user, String(action.agent), {
				messageId: clean(String(action.messageId), 100),
				action: verb,
				...(typeof action.body === "string" && { body: action.body }),
			}),
		});
	},
	"acting.options": async (ctx, user, link, action) =>
		ok({
			options: await ctx.service.acting.optionsFor(
				user,
				ctx.rpFor(link),
				relayedAct(action),
				`node:${link.node.nodeId}`,
			),
		}),
	"acting.run": async (ctx, user, link, action) =>
		ok({
			result: await ctx.service.acting.runFor(
				user,
				ctx.rpFor(link),
				{ ...relayedAct(action), assertion: action.assertion },
				link.name,
			),
		}),
	"launch.status": handleLaunch,
	"launch.receipt": handleLaunch,
	"launch.options": handleLaunch,
	"launch.refs": handleLaunch,
	ask: async (ctx, user, _link, action) => {
		authorize(user, "lookup");
		return ok({
			response: await ctx.service.ask.local(
				{
					question: String(action.question ?? "").slice(0, 2000),
					...(typeof action.selector === "string" && {
						selector: action.selector.slice(0, 4000),
					}),
				},
				{ localOnly: true },
			),
		});
	},
	"project.overlaps": async (ctx, user, _link, action) => {
		authorize(user, "transcript.read");
		if (
			typeof action.project !== "string" ||
			!action.project ||
			action.project.length > 512 ||
			!Number.isInteger(action.limit) ||
			action.limit < 1 ||
			action.limit > 150
		)
			return fail("bad_request", "Invalid overlap scope");
		return ok({
			result: await ctx.service.ask.overlaps(action.project, undefined, user, {
				localOnly: true,
				limit: action.limit,
			}),
		});
	},
	"search.saved": async (ctx, user, _link, action) => {
		authorize(user, "transcript.read");
		if (
			typeof action.q !== "string" ||
			action.q.length > 200 ||
			(action.cursor !== undefined &&
				(typeof action.cursor !== "string" || action.cursor.length > 64))
		)
			return fail("bad_request", "Invalid saved message search");
		return ok(
			await ctx.service.messages.saved(
				action.q,
				user,
				Number(action.limit) || 20,
				undefined,
				action.cursor,
			),
		);
	},
	"search.messages": async (ctx, user, _link, action) => {
		if (action.agent !== undefined && typeof action.agent !== "string")
			return fail("bad_request", "Expected a local conversation ID");
		const { agent, cursor } = action;
		if (
			cursor !== undefined &&
			(typeof cursor !== "string" || !agent || cursor.length > 4096)
		)
			return fail("bad_cursor", "Invalid transcript search cursor");
		authorize(user, "transcript.read", agent);
		if (agent?.includes("/") && !isLocalSubagentId(agent))
			return fail("not_found", `no agent ${agent}`);
		const q = String(action.q ?? "").slice(0, 200);
		const limit = Number(action.limit) || 20;
		const found =
			agent === undefined
				? ctx.service.messages.local(q, { limit })
				: await ctx.service.messages.scopedLocal(q, agent, limit, cursor);
		return ok({
			...found,
			...(agent &&
				(isLocalSubagentId(agent)
					? { childRange: true }
					: { rootRange: true })),
		});
	},
	"approval.options": async (ctx, user, link, action) => {
		const decision = checkApproval(action.id, action.decision);
		const r = await ctx.service.approvals.options(
			user,
			ctx.rpFor(link),
			String(action.id),
			decision,
			{
				note: typeof action.note === "string" ? action.note : null,
				answer: action.answer,
				requester: `node:${link.node.nodeId}`,
			},
		);
		if ("register" in r)
			throw new RpcError(
				"no_passkey",
				`no passkey on ${ctx.service.machine} yet: open Pulsar on ${ctx.service.machine} and prove you're human there`,
			);
		return ok(r);
	},
	"approval.decide": async (ctx, user, link, action) => {
		const decision = checkApproval(action.id, action.decision);
		return ok({
			response: await ctx.service.approvals.decide(
				user,
				ctx.rpFor(link),
				String(action.id),
				{
					decision,
					...(typeof action.note === "string" && { note: action.note }),
					...(action.answer !== undefined && { answer: action.answer }),
					assertion: action.assertion,
				},
			),
		});
	},
	"hosted.list": async (ctx, user, _link, action) => {
		authorize(user, "hosted");
		return ok({
			providers: await ctx.service.hosted.observe(action.fresh === true),
		});
	},
	"hosted.detail": async (ctx, user, _link, action) =>
		ok({
			detail: await ctx.service.hostedTask(user, action.provider, action.id),
		}),
	"hosted.older": async (ctx, user, _link, action) =>
		ok({
			page: await ctx.service.olderHostedTasks(user, {
				provider: action.provider,
				cursor: action.cursor,
				machine: ctx.service.machineId,
			}),
		}),
	"usage.rows": (ctx, user, _link, action) => {
		authorize(user, "usage");
		const period = USAGE_PERIODS.includes(action.period) ? action.period : "7d";
		const tz = Math.max(-1440, Math.min(1440, Number(action.tz) || 0));
		return ok({ usage: ctx.service.usage.local(period, tz) });
	},
	"usage.agent": async (ctx, user, _link, action) =>
		ok({
			usage: await ctx.service.localAgentUsage(String(action.agent), user),
		}),
	"diag.read": async (ctx, user, _link, action) => {
		authorize(user, "diagnostics");
		return ok({
			report: await ctx.service.diagnostics.local.read(action.fresh === true),
		});
	},
	"terminal.list": async (ctx, user) =>
		ok({
			items: await ctx.service.terminals.list(
				requireTerminalUser(user, "lists").login,
			),
		}),
	"terminal.poll": (ctx, user, _link, action) => {
		const t = terminalTarget(user, "reads", action.termId);
		return ok({
			poll: ctx.service.terminals.pollLocal(
				t.id,
				Math.max(0, Number(action.cursor) || 0),
				t.login,
			),
		});
	},
	"terminal.write": async (ctx, user, _link, action) => {
		const t = terminalTarget(user, "writes to", action.termId);
		if (typeof action.data !== "string")
			throw new RpcError("bad_request", "Terminal input must be a string.");
		if (Buffer.byteLength(action.data, "utf8") > 16 * 1024)
			throw new RpcError("too_large", "Terminal input exceeds 16 KB limit.");
		await ctx.service.terminals.write(t.id, t.login, action.data);
		return ok();
	},
	"terminal.resize": async (ctx, user, _link, action) => {
		const t = terminalTarget(user, "resizes", action.termId);
		await ctx.service.terminals.resize(
			t.id,
			t.login,
			Math.max(20, Math.min(400, Math.floor(Number(action.cols) || 100))),
			Math.max(5, Math.min(150, Math.floor(Number(action.rows) || 28))),
		);
		return ok();
	},
	"terminal.close": async (ctx, user, _link, action) => {
		const t = terminalTarget(user, "closes", action.termId);
		await ctx.service.terminals.close(t.id, t.login);
		return ok();
	},
};

export async function dispatchPerform(
	ctx: FedActionsCtx,
	user: Principal,
	link: Peer,
	action: FedAction,
): Promise<FrameResult> {
	const op = action?.op;
	const handler =
		op && Object.hasOwn(HANDLERS, op)
			? (HANDLERS[op] as (
					ctx: FedActionsCtx,
					user: Principal,
					link: Peer,
					action: FedAction,
				) => Promise<FrameResult> | FrameResult)
			: null;
	if (handler) return await handler(ctx, user, link, action);
	if (op && op.startsWith("plugin.") && ctx.pluginAction) {
		const raw = action as unknown as Record<string, unknown>;
		const params =
			raw.params && typeof raw.params === "object"
				? (raw.params as Record<string, unknown>)
				: raw;
		const handled = await ctx.pluginAction(op, link.machineId, user, params);
		if (handled) return handled;
	}
	return fail("unsupported", `unknown action ${String(op).slice(0, 40)}`);
}

export function relayedAct(action: {
	name: unknown;
	agent: unknown;
	params: unknown;
}): RelayedAct {
	return {
		op: String(action.name).slice(0, 40) as RelayedAct["op"],
		agent: typeof action.agent === "string" ? action.agent.slice(0, 300) : null,
		params: action.params ?? null,
	};
}
