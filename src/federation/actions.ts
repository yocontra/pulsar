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
}

export function fail(code: string, message: string): FrameResult {
	return { ok: false, code, message };
}

export async function dispatchPerform(
	ctx: FedActionsCtx,
	user: Principal,
	link: Peer,
	action: FedAction,
): Promise<FrameResult> {
	switch (action?.op) {
		case "sessions.saved": {
			authorize(user, "agents");
			if (typeof action.q !== "string" || action.q.length > 200)
				return fail("bad_request", "Invalid saved conversation query");
			return {
				ok: true,
				...(await ctx.service.app.discoverSavedSessions(user, action.q)),
			};
		}
		case "sessions.detail": {
			authorize(user, "agents");
			if (
				typeof action.agent !== "string" ||
				!action.agent ||
				action.agent.length > 512 ||
				action.agent.includes("/")
			)
				return fail("bad_request", "Expected a local conversation ID");
			return {
				ok: true,
				row: await ctx.service.app.agent(user, action.agent),
			};
		}
		case "transcript.page": {
			authorize(user, "transcript.read", action.agent);
			if (
				typeof action.agent !== "string" ||
				(!isLocalSubagentId(action.agent) && action.agent.includes("/"))
			)
				return fail("not_found", `no agent ${String(action.agent)}`);
			const page = await ctx.service.transcripts.page(
				String(action.agent),
				typeof action.cursor === "string" ? action.cursor : null,
			);
			return { ok: true, page };
		}
		case "subagents.list": {
			const agent = action.agent;
			authorize(user, "agents");
			if (
				typeof agent !== "string" ||
				!agent ||
				agent.length > 512 ||
				agent.includes("/")
			)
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
				return {
					ok: true,
					list: {
						agentId: agent,
						items: row ? [row] : [],
						total: row ? 1 : 0,
						running: row?.state === "running" ? 1 : 0,
					},
				};
			}
			return {
				ok: true,
				list: await ctx.service.subagents.list(
					agent,
					undefined,
					action.includeOlder === true,
				),
			};
		}
		case "transcript.image": {
			authorize(user, "transcript.read", action.agent);
			if (
				typeof action.agent !== "string" ||
				(!isLocalSubagentId(action.agent) && action.agent.includes("/"))
			)
				return fail("not_found", `no agent ${String(action.agent)}`);
			const image = await ctx.service.transcripts.image(
				String(action.agent),
				String(action.imageId),
			);
			return {
				ok: true,
				mediaType: image.mediaType,
				data: image.data.toString("base64"),
			};
		}
		case "agents.inspect":
		case "agents.inspect.part": {
			const agent = String(action.agent);
			authorize(user, "agents.inspect", agent);
			if (!isLocalSubagentId(agent) && agent.includes("/"))
				return fail("not_found", `no agent ${agent}`);
			if (action.op === "agents.inspect.part")
				return {
					ok: true,
					...(await ctx.service.inspector.part(
						String(action.token).slice(0, 64),
						String(action.name),
						Number(action.offset),
					)),
				};
			const input =
				action.input && typeof action.input === "object" ? action.input : {};
			return {
				ok: true,
				...(await ctx.service.inspector.forPeer(
					user,
					agent,
					inspectInput(input),
				)),
			};
		}
		case "changes.summary": {
			const agent = String(action.agent);
			authorize(user, "transcript.read", agent);
			if (
				!isLocalSubagentId(agent) &&
				(agent.includes("/") || !ctx.service.registry.get(agent))
			)
				return fail("not_found", `no agent ${agent}`);
			const summary = await ctx.service.changes.summary(
				agent,
				action.mode === "base" ? "base" : "worktree",
				undefined,
				"user",
				action.cursor,
			);
			return { ok: true, summary };
		}
		case "changes.file": {
			const agent = String(action.agent);
			authorize(user, "transcript.read", agent);
			if (
				!isLocalSubagentId(agent) &&
				(agent.includes("/") || !ctx.service.registry.get(agent))
			)
				return fail("not_found", `no agent ${agent}`);
			const diff = await ctx.service.changes.file(
				agent,
				action.mode === "base" ? "base" : "worktree",
				String(action.path).slice(0, 4096),
				undefined,
				action.cursor,
			);
			return { ok: true, diff };
		}
		case "attachments.forward": {
			if (user.kind !== "human")
				return fail("forbidden", "Only the operator can forward attachments");
			if (typeof action.agent !== "string" || typeof action.child !== "string")
				return fail("bad_request", "Expected exact local parent and child IDs");
			const lines = await ctx.service.attachments.forwardLines(
				user.login,
				action.agent,
				action.child,
				action.refs,
				action.session,
			);
			return { ok: true, lines };
		}
		case "attachments.progress":
		case "attachments.chunk": {
			const agent = String(action.agent);
			if (user.kind !== "human")
				return fail(
					"forbidden",
					"only the human operator attaches files on other machines",
				);
			const upload = String(action.upload).slice(0, 100);
			const index = Number(action.index);
			if (action.op === "attachments.progress")
				return {
					ok: true,
					...(await ctx.service.attachments.localProgress(
						user.login,
						agent,
						upload,
						index,
					)),
				};
			const data = Buffer.from(String(action.data ?? ""), "base64");
			if (data.length > ATTACH_LIMITS.chunkBytes)
				return fail("too_large", "chunk over 1 MB");
			// Only into this login's open upload, checked against its signed hashes.
			const r = await ctx.service.attachments.write(
				user.login,
				agent,
				upload,
				index,
				Number(action.offset),
				data,
				action.resume === true,
			);
			return { ok: true, ...r };
		}
		case "files.search":
		case "files.tree":
		case "files.read": {
			const agent = action.agent;
			authorize(user, "transcript.read", agent);
			if (
				typeof agent !== "string" ||
				(!isLocalSubagentId(agent) && agent.includes("/"))
			)
				return fail("not_found", `no agent ${String(agent)}`);
			if (action.op === "files.search")
				return {
					ok: true,
					files: await ctx.service.files.search(
						agent,
						String(action.q ?? "").slice(0, 200),
					),
				};
			const path = String(action.path ?? "").slice(0, 4096);
			if (action.op === "files.tree")
				return { ok: true, tree: await ctx.service.files.tree(agent, path) };
			if (!action.raw)
				return {
					ok: true,
					content: await ctx.service.files.read(
						agent,
						path,
						undefined,
						action.reveal === true,
					),
				};
			const image = await ctx.service.files.image(agent, path);
			return {
				ok: true,
				mediaType: image.mediaType,
				data: image.data.toString("base64"),
			};
		}
		case "controls.read": {
			const agent = String(action.agent);
			authorize(user, "transcript.read", agent);
			if (
				!ctx.service.registry.get(agent) &&
				!(action.what === "commands" && isLocalSubagentId(agent))
			)
				return fail("not_found", `no agent ${agent}`);
			return action.what === "commands"
				? { ok: true, commands: await ctx.service.controls.commands(agent) }
				: { ok: true, modes: await ctx.service.controls.modes(agent) };
		}
		case "git.read": {
			const agent = String(action.agent);
			authorize(user, "transcript.read", agent);
			if (!ctx.service.registry.get(agent))
				return fail("not_found", `no agent ${agent}`);
			if (action.what === "pr")
				return { ok: true, pr: await ctx.service.git.pr(agent) };
			return { ok: true, status: await ctx.service.git.status(agent) };
		}
		case "issue.read": {
			const agent = String(action.agent);
			authorize(user, "transcript.read", agent);
			if (!ctx.service.registry.get(agent))
				return fail("not_found", `no agent ${agent}`);
			return { ok: true, issue: await ctx.service.issues.details(agent) };
		}
		case "git.review": {
			const agent = String(action.agent);
			authorize(user, "transcript.read", agent);
			if (!ctx.service.registry.get(agent))
				return fail("not_found", `no agent ${agent}`);
			if (typeof action.path === "string")
				return {
					ok: true,
					patch: await ctx.service.prReview.file(
						agent,
						action.path.slice(0, 4096),
					),
				};
			return { ok: true, review: await ctx.service.prReview.review(agent) };
		}
		case "stop.options": {
			const agent = String(action.agent);
			if (user.kind !== "human")
				return fail(
					"forbidden",
					"only the human operator stops agents on other machines",
				);
			if (!(await ctx.hasStopTarget(agent)))
				return fail("not_found", `no agent ${agent}`);
			const options = await ctx.service.approvals.passkeys.stopOptions(
				user.login,
				ctx.rpFor(link),
				agent,
				`node:${link.node.nodeId}`,
			);
			return { ok: true, options };
		}
		case "stop": {
			const agent = String(action.agent);
			if (user.kind !== "human")
				return fail(
					"forbidden",
					"only the human operator stops agents on other machines",
				);
			if (!(await ctx.hasStopTarget(agent)))
				return fail("not_found", `no agent ${agent}`);
			// This node's own challenge, credential and expected origin.
			const signer = await ctx.service.approvals.passkeys.verifyStop(
				user.login,
				ctx.rpFor(link),
				agent,
				action.assertion,
			);
			const result = await ctx.service.stopAgent(
				{ ...user, verified: true },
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
			return { ok: true, result };
		}
		case "queue.list": {
			const agent = String(action.agent);
			const items = (await ctx.service.queue.list(user, agent)).items;
			return { ok: true, items };
		}
		case "queue.act": {
			const agent = String(action.agent);
			const verb = action.action;
			if (verb !== "withdraw" && verb !== "promote" && verb !== "edit")
				return fail("bad_request", "unknown queue action");
			const receipt = await ctx.service.queue.relayed(user, agent, {
				messageId: clean(String(action.messageId), 100),
				action: verb,
				...(typeof action.body === "string" ? { body: action.body } : {}),
			});
			return { ok: true, receipt };
		}
		case "acting.options": {
			// This node's own challenge, bound to the op, target and params.
			const options = await ctx.service.acting.optionsFor(
				user,
				ctx.rpFor(link),
				relayedAct(action),
				`node:${link.node.nodeId}`,
			);
			return { ok: true, options };
		}
		case "acting.run": {
			// Verified here with this node's challenge and credentials; the
			// frame itself grants nothing.
			const result = await ctx.service.acting.runFor(
				user,
				ctx.rpFor(link),
				{ ...relayedAct(action), assertion: action.assertion },
				link.name,
			);
			return { ok: true, result };
		}
		case "launch.status":
		case "launch.receipt":
		case "launch.options":
		case "launch.refs": {
			// Reads for the human operator only (checked by the service).
			const result = await ctx.service.launches.readHere(user, {
				op: action.op,
				id: String((action as { id?: unknown }).id ?? ""),
				nonce: String((action as { nonce?: unknown }).nonce ?? "").slice(0, 65),
				cwd: String((action as { cwd?: unknown }).cwd ?? ""),
			} as LaunchRead);
			return { ok: true, result };
		}
		case "ask": {
			authorize(user, "lookup");
			const response = await ctx.service.ask.local(
				{
					question: String(action.question ?? "").slice(0, 2000),
					...(typeof action.selector === "string"
						? { selector: action.selector.slice(0, 4000) }
						: {}),
				},
				{ localOnly: true },
			);
			return { ok: true, response };
		}
		case "project.overlaps": {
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
			const result = await ctx.service.ask.overlaps(
				action.project,
				undefined,
				user,
				{
					localOnly: true,
					limit: action.limit,
				},
			);
			return { ok: true, result };
		}
		case "search.saved": {
			authorize(user, "transcript.read");
			if (
				typeof action.q !== "string" ||
				action.q.length > 200 ||
				(action.cursor !== undefined &&
					(typeof action.cursor !== "string" || action.cursor.length > 64))
			)
				return fail("bad_request", "Invalid saved message search");
			return {
				ok: true,
				...(await ctx.service.messages.saved(
					action.q,
					user,
					Number(action.limit) || 20,
					undefined,
					action.cursor,
				)),
			};
		}
		case "search.messages": {
			// Transcript text: the transcript.read rule, like a page read.
			if (action.agent !== undefined && typeof action.agent !== "string")
				return fail("bad_request", "Expected a local conversation ID");
			const agent = action.agent;
			const cursor = action.cursor;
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
			return {
				ok: true,
				...found,
				...(agent &&
					(isLocalSubagentId(agent)
						? { childRange: true }
						: { rootRange: true })),
			};
		}
		case "approval.options": {
			// Only this node's own prompts: never relay on to a third node.
			if (String(action.id).includes("/"))
				return fail("not_found", "no such approval here");
			const decision = action.decision;
			if (!["allow-once", "allow-session", "deny", "answer"].includes(decision))
				return fail(
					"bad_request",
					"decision: allow-once, allow-session, deny or answer",
				);
			const r = await ctx.service.approvals.options(
				user,
				ctx.rpFor(link),
				String(action.id),
				decision,
				{
					note: typeof action.note === "string" ? action.note : null,
					answer: action.answer,
					// The relaying node's bucket, from the link (not the frame).
					requester: `node:${link.node.nodeId}`,
				},
			);
			// Credentials are enrolled per node, with this node's own code.
			if ("register" in r)
				return fail(
					"no_passkey",
					`no passkey on ${ctx.service.machine} yet: open Pulsar on ${ctx.service.machine} and prove you're human there`,
				);
			return { ok: true, ...r };
		}
		case "approval.decide": {
			// The browser signed this node's challenge; verified here, like
			// a decision from this node's own app (only the origin differs).
			if (String(action.id).includes("/"))
				return fail("not_found", "no such approval here");
			const decision = action.decision;
			if (!["allow-once", "allow-session", "deny", "answer"].includes(decision))
				return fail(
					"bad_request",
					"decision: allow-once, allow-session, deny or answer",
				);
			// No `session` is passed: a peer's word is never a passkey session
			// here, so without an assertion this is refused (`session_required`).
			const response = await ctx.service.approvals.decide(
				user,
				ctx.rpFor(link),
				String(action.id),
				{
					decision,
					...(typeof action.note === "string" ? { note: action.note } : {}),
					...(action.answer !== undefined ? { answer: action.answer } : {}),
					assertion: action.assertion,
				},
			);
			return { ok: true, response };
		}
		case "hosted.list":
			authorize(user, "hosted");
			return {
				ok: true,
				providers: await ctx.service.hosted.observe(action.fresh === true),
			};
		case "hosted.detail":
			return {
				ok: true,
				detail: await ctx.service.hostedTask(user, action.provider, action.id),
			};
		case "hosted.older":
			return {
				ok: true,
				page: await ctx.service.olderHostedTasks(user, {
					provider: action.provider,
					cursor: action.cursor,
					machine: ctx.service.machineId,
				}),
			};
		case "usage.rows": {
			authorize(user, "usage");
			const period = USAGE_PERIODS.includes(action.period)
				? action.period
				: "7d";
			const tz = Math.max(-1440, Math.min(1440, Number(action.tz) || 0));
			return { ok: true, usage: ctx.service.usage.local(period, tz) };
		}
		case "usage.agent":
			return {
				ok: true,
				usage: await ctx.service.localAgentUsage(String(action.agent), user),
			};
		case "diag.read": {
			authorize(user, "diagnostics");
			return {
				ok: true,
				report: await ctx.service.diagnostics.local.read(action.fresh === true),
			};
		}
		case "terminal.list": {
			authorize(user, "terminal.io");
			if (user.kind !== "human")
				return fail("forbidden", "Only the operator lists terminals.");
			return {
				ok: true,
				items: await ctx.service.terminals.list(user.login),
			};
		}
		case "terminal.poll": {
			authorize(user, "terminal.io");
			if (user.kind !== "human")
				return fail("forbidden", "Only the operator reads terminals.");
			return {
				ok: true,
				poll: ctx.service.terminals.pollLocal(
					clean(String(action.termId), 120),
					Math.max(0, Number(action.cursor) || 0),
					user.login,
				),
			};
		}
		case "terminal.write": {
			authorize(user, "terminal.io");
			if (user.kind !== "human")
				return fail("forbidden", "Only the operator writes to terminals.");
			if (typeof action.data !== "string")
				return fail("bad_request", "Terminal input must be a string.");
			if (Buffer.byteLength(action.data, "utf8") > 16 * 1024)
				return fail("too_large", "Terminal input exceeds 16 KB limit.");
			await ctx.service.terminals.write(
				clean(String(action.termId), 120),
				user.login,
				action.data,
			);
			return { ok: true };
		}
		case "terminal.resize": {
			authorize(user, "terminal.io");
			if (user.kind !== "human")
				return fail("forbidden", "Only the operator resizes terminals.");
			const cols = Math.max(
				20,
				Math.min(400, Math.floor(Number(action.cols) || 100)),
			);
			const rows = Math.max(
				5,
				Math.min(150, Math.floor(Number(action.rows) || 28)),
			);
			await ctx.service.terminals.resize(
				clean(String(action.termId), 120),
				user.login,
				cols,
				rows,
			);
			return { ok: true };
		}
		case "terminal.close": {
			authorize(user, "terminal.io");
			if (user.kind !== "human")
				return fail("forbidden", "Only the operator closes terminals.");
			await ctx.service.terminals.close(
				clean(String(action.termId), 120),
				user.login,
			);
			return { ok: true };
		}
		default:
			return fail(
				"unsupported",
				`unknown action ${String((action as { op?: unknown })?.op).slice(0, 40)}`,
			);
	}
}

/** An acting frame's act, checked for shape (the op name by the service). */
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
