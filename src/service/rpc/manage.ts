import { parseAddress } from "../../address.ts";
import type {
	GitSuggestParams,
	HitlAnswer,
	HitlRequestInfo,
	HitlStatus,
	IntegrationsStatus,
	LaneCreateParams,
	LaneTaskInput,
	RoomDetail,
	RoomKind,
	RoomMessageInfo,
	RoomRole,
	RoomSummary,
	ScheduleCreateParams,
	ScheduleUpdateParams,
	TerminalAttachInfo,
	WorkflowInfo,
	WorkflowRunInfo,
} from "../../http/wire.ts";
import { RpcError } from "../../rpc.ts";
import type { Store } from "../../store.ts";
import { authorize } from "../authorize.ts";
import type { Caller, Principal } from "../caller.ts";
import { listForgeIssues } from "../forges.ts";
import type { GuardrailsService } from "../guardrails.ts";
import type { HitlService } from "../hitl.ts";
import type { LanesService } from "../lanes.ts";
import type { Mailbox } from "../mailbox.ts";
import type { Registry } from "../registry.ts";
import type { SchedulesService } from "../schedules.ts";
import { clampInt } from "../util.ts";
import type { Waiters } from "../waiters.ts";
import type { WorkflowsService } from "../workflows.ts";
import { detectRepoScripts } from "../workspace-detect.ts";

export interface ManageRpcCtx {
	store: Store;
	registry: Registry;
	lanes: LanesService;
	schedules: SchedulesService;
	workflows: WorkflowsService;
	hitl: HitlService;
	guardrails: GuardrailsService;
	mailbox: Mailbox;
	waiters: Waiters;
	machine: string;
	serviceMode: boolean;
	onShutdown(): void;
	agentCheckpoints(id: string, as: Principal): unknown;
	gitWhy(
		sha: string,
		repoRoot: string | undefined,
		as: Principal,
	): Promise<unknown>;
	fleetStatus(as: Principal): Promise<unknown>;
	listRooms(as: Principal, includeArchived?: boolean): { items: RoomSummary[] };
	getRoom(
		as: Principal,
		slug: string,
		opts?: { sinceSeq?: number; limit?: number; markRead?: boolean },
	): RoomDetail;
	createRoom(
		as: Principal,
		params: {
			slug: string;
			title?: string;
			goal?: string | null;
			kind?: RoomKind;
			members?: string[];
		},
	): Promise<unknown>;
	postRoomMessage(
		as: Principal,
		slug: string,
		params: {
			body: string;
			title?: string;
			goal?: string | null;
			kind?: RoomKind;
			members?: string[];
			role?: RoomRole;
			targetIds?: string[];
			priority?: "normal" | "urgent" | "fyi";
			expectReply?: boolean;
		},
	): Promise<unknown>;
	joinRoom(
		as: Principal,
		slug: string,
		member: string,
		role?: RoomRole,
	): Promise<{ room: RoomSummary }>;
	leaveRoom(
		as: Principal,
		slug: string,
		memberId: string,
	): { room: RoomSummary };
	pinRoomMessage(
		as: Principal,
		slug: string,
		msgId: string,
		pinned: boolean,
	): { roomMessage: RoomMessageInfo };
	archiveRoom(
		as: Principal,
		slug: string,
		archived?: boolean,
	): { room: RoomSummary };
	startCommittee(
		as: Principal,
		params: {
			topic: string;
			slug?: string;
			title?: string;
			agentIds?: string[];
		},
	): Promise<unknown>;
	startAdvisor(
		as: Principal,
		params: {
			question: string;
			targetAgentId?: string;
			advisorId?: string;
			slug?: string;
			title?: string;
		},
	): Promise<unknown>;
	attachInfo(rawAgent: string, as: Principal): Promise<TerminalAttachInfo>;
	suggestGit(
		as: Principal,
		agentId: string,
		params: GitSuggestParams,
	): Promise<unknown>;
	integrationsStatus(): Promise<IntegrationsStatus>;
	execRepoScript(cwd: string, scriptId: string): Promise<unknown>;
}

export async function handleManageRpc(
	ctx: ManageRpcCtx,
	method: string,
	caller: Caller,
	p: Record<string, unknown>,
): Promise<unknown> {
	const { registry } = ctx;
	switch (method) {
		case "checkpoints.list": {
			const rawAgent = String(p.agent ?? "");
			const addr = parseAddress(rawAgent);
			if (addr.kind !== "agent")
				throw new RpcError(
					"bad_request",
					`checkpoints.list requires an agent:<name-or-id> address, got "${rawAgent}".`,
				);
			const sender =
				caller.principal.kind === "agent"
					? registry.self(caller)
					: registry.operator();
			const found = registry.resolveAgentAddress(addr.target, sender)[0];
			if (!found)
				throw new RpcError("not_found", `No agent matches "${rawAgent}".`);
			return ctx.agentCheckpoints(found.id, caller.principal);
		}
		case "git.why":
			return await ctx.gitWhy(
				String(p.sha ?? ""),
				typeof p.repoRoot === "string" ? p.repoRoot : undefined,
				caller.principal,
			);
		case "fleet.status":
			return await ctx.fleetStatus(caller.principal);
		case "rooms.list":
			return ctx.listRooms(caller.principal, p.includeArchived === true);
		case "rooms.get":
			return ctx.getRoom(caller.principal, String(p.slug ?? ""), {
				...(typeof p.sinceSeq === "number"
					? { sinceSeq: Math.trunc(p.sinceSeq) }
					: {}),
				limit: clampInt(p.limit, 100, 1, 200),
				markRead: p.markRead !== false,
			});
		case "rooms.create":
			return await ctx.createRoom(caller.principal, {
				slug: String(p.slug ?? ""),
				...(typeof p.title === "string" ? { title: p.title } : {}),
				...(typeof p.goal === "string" || p.goal === null
					? { goal: p.goal }
					: {}),
				...(p.kind === "room" || p.kind === "swarm" || p.kind === "committee"
					? { kind: p.kind }
					: {}),
				...(Array.isArray(p.members) ? { members: p.members.map(String) } : {}),
			});
		case "rooms.post":
			return await ctx.postRoomMessage(caller.principal, String(p.slug ?? ""), {
				body: String(p.body ?? ""),
				...(typeof p.title === "string" ? { title: p.title } : {}),
				...(typeof p.goal === "string" || p.goal === null
					? { goal: p.goal }
					: {}),
				...(p.kind === "room" || p.kind === "swarm" || p.kind === "committee"
					? { kind: p.kind }
					: {}),
				...(Array.isArray(p.members) ? { members: p.members.map(String) } : {}),
				...(p.priority === "urgent" ||
				p.priority === "normal" ||
				p.priority === "fyi"
					? { priority: p.priority }
					: {}),
				...(typeof p.pinned === "boolean" ? { pinned: p.pinned } : {}),
				...(typeof p.replyTo === "string" || p.replyTo === null
					? { replyTo: p.replyTo }
					: {}),
			});
		case "rooms.join":
			return await ctx.joinRoom(
				caller.principal,
				String(p.slug ?? ""),
				String(p.member ?? ""),
				(p.role as RoomRole) ?? "member",
			);
		case "rooms.leave":
			return ctx.leaveRoom(
				caller.principal,
				String(p.slug ?? ""),
				String(p.memberId ?? ""),
			);
		case "rooms.pin":
			return ctx.pinRoomMessage(
				caller.principal,
				String(p.slug ?? ""),
				String(p.msgId ?? ""),
				p.pinned !== false,
			);
		case "rooms.archive":
			return ctx.archiveRoom(
				caller.principal,
				String(p.slug ?? ""),
				p.archived !== false,
			);
		case "rooms.committee":
			return await ctx.startCommittee(caller.principal, {
				topic: String(p.topic ?? ""),
				...(typeof p.slug === "string" ? { slug: p.slug } : {}),
				...(typeof p.title === "string" ? { title: p.title } : {}),
				...(Array.isArray(p.agentIds)
					? { agentIds: p.agentIds.map(String) }
					: {}),
			});
		case "rooms.advisor":
			return await ctx.startAdvisor(caller.principal, {
				question: String(p.question ?? ""),
				...(typeof p.targetAgentId === "string"
					? { targetAgentId: p.targetAgentId }
					: {}),
				...(typeof p.advisorId === "string" ? { advisorId: p.advisorId } : {}),
				...(typeof p.slug === "string" ? { slug: p.slug } : {}),
				...(typeof p.title === "string" ? { title: p.title } : {}),
			});
		case "agent.attach_info":
			return await ctx.attachInfo(String(p.agent ?? ""), caller.principal);
		case "git.suggest":
			return await ctx.suggestGit(caller.principal, String(p.agent ?? ""), {
				kind: p.kind === "pr" ? "pr" : "commit",
				...(Array.isArray(p.files) ? { files: p.files.map(String) } : {}),
			});
		case "settings.integrations.read":
			authorize(caller.principal, "settings.integrations.read");
			return await ctx.integrationsStatus();
		case "forges.issues": {
			authorize(caller.principal, "forges.issues");
			const prov =
				p.provider === "github" ||
				p.provider === "gitlab" ||
				p.provider === "linear" ||
				p.provider === "jira"
					? p.provider
					: "all";
			return await listForgeIssues({
				cwd: typeof p.cwd === "string" && p.cwd.trim() ? p.cwd.trim() : null,
				provider: prov,
				...(typeof p.query === "string" ? { query: p.query } : {}),
				...(typeof p.limit === "number" ? { limit: p.limit } : {}),
			});
		}
		case "scripts.list": {
			const rawAgent = String(p.agent ?? "");
			const addr = parseAddress(rawAgent);
			if (addr.kind !== "agent")
				throw new RpcError(
					"bad_request",
					`scripts.list requires an agent:<name-or-id> address, got "${rawAgent}".`,
				);
			const sender =
				caller.principal.kind === "agent"
					? registry.self(caller)
					: registry.operator();
			const found = registry.resolveAgentAddress(addr.target, sender)[0];
			if (!found?.cwd) return { scripts: [] };
			return { scripts: await detectRepoScripts(found.cwd) };
		}
		case "scripts.exec": {
			if (caller.principal.kind === "agent")
				throw new RpcError(
					"forbidden",
					"Agents cannot run arbitrary scripts directly over RPC.",
				);
			const rawAgent = String(p.agent ?? "");
			const addr = parseAddress(rawAgent);
			if (addr.kind !== "agent")
				throw new RpcError(
					"bad_request",
					`scripts.exec requires an agent:<name-or-id> address, got "${rawAgent}".`,
				);
			const found = registry.resolveAgentAddress(
				addr.target,
				registry.operator(),
			)[0];
			if (!found?.cwd)
				throw new RpcError("not_found", "Agent workspace folder is unknown.");
			const scriptId = String(p.scriptId ?? "");
			return await ctx.execRepoScript(found.cwd, scriptId);
		}
		case "profiles.list":
			return { profiles: ctx.store.listProfiles() };
		case "profiles.save": {
			if (caller.principal.kind === "agent")
				throw new RpcError("forbidden", "Agents cannot modify saved profiles.");
			const name = String(p.name ?? "").trim();
			if (!name) throw new RpcError("bad_request", "Profile name is required.");
			return {
				profile: ctx.store.upsertProfile({
					...(typeof p.id === "string" && p.id ? { id: p.id } : {}),
					name,
					harness: typeof p.harness === "string" ? p.harness : null,
					model: typeof p.model === "string" ? p.model : null,
					effort: typeof p.effort === "string" ? p.effort : null,
					mode: typeof p.mode === "string" ? p.mode : null,
					worktree: p.worktree === true,
					copyEnv: p.copyEnv !== false,
					tags: Array.isArray(p.tags) ? p.tags.map(String) : [],
					promptPrefix:
						typeof p.promptPrefix === "string" ? p.promptPrefix : null,
					setupCmd: typeof p.setupCmd === "string" ? p.setupCmd : null,
				}),
			};
		}
		case "profiles.delete": {
			if (caller.principal.kind === "agent")
				throw new RpcError("forbidden", "Agents cannot delete saved profiles.");
			const idOrName = String(p.id ?? p.name ?? "");
			return { deleted: ctx.store.deleteProfile(idOrName) };
		}
		case "settings.control_policy": {
			if (p.policy !== undefined) {
				if (caller.principal.kind === "agent")
					throw new RpcError(
						"forbidden",
						"Agents cannot change the control policy.",
					);
				if (
					p.policy !== "confirm" &&
					p.policy !== "auto-owned" &&
					p.policy !== "deny"
				)
					throw new RpcError(
						"bad_request",
						'policy must be "confirm", "auto-owned", or "deny".',
					);
				ctx.store.setAgentControlPolicy(p.policy);
			}
			return { policy: ctx.store.getAgentControlPolicy() };
		}
		case "shutdown":
			if (ctx.serviceMode)
				throw new RpcError(
					"service_mode",
					"this daemon runs as a service; stop it with launchctl or systemctl",
				);
			ctx.onShutdown();
			return { ok: true };
		case "lanes.list":
			return {
				items: ctx.lanes.list({
					includeArchived: p.includeArchived === true,
				}),
			};
		case "lanes.get": {
			const d = ctx.lanes.get(stripLane(String(p.slug ?? "")));
			if (!d) throw new RpcError("not_found", `No lane ${p.slug}.`);
			return d;
		}
		case "lanes.create": {
			const c = callerIdent(caller, ctx.registry);
			return ctx.lanes.create(
				{
					slug: stripLane(String(p.slug ?? "")),
					title: String(p.title ?? ""),
					...(p.goal !== undefined
						? { goal: p.goal === null ? null : String(p.goal) }
						: {}),
					...(p.roomSlug !== undefined
						? {
								roomSlug:
									p.roomSlug === null ? null : stripRoom(String(p.roomSlug)),
							}
						: {}),
					...(p.contract !== undefined
						? {
								contract: p.contract === null ? null : String(p.contract),
							}
						: {}),
					...(Array.isArray(p.tasks) ? { tasks: asTaskInputs(p.tasks) } : {}),
				},
				c,
			);
		}
		case "lanes.add_tasks":
			return ctx.lanes.addTasks(
				stripLane(String(p.slug ?? "")),
				asTaskInputs(p.tasks),
			);
		case "lanes.claim": {
			const c = callerIdent(caller, ctx.registry);
			const slug = stripLane(String(p.slug ?? ""));
			const leaseSec = typeof p.leaseSec === "number" ? p.leaseSec : undefined;
			const waitSeconds =
				typeof p.waitSeconds === "number"
					? clampInt(p.waitSeconds, 0, 0, 300)
					: 0;
			if (waitSeconds <= 0) {
				return ctx.lanes.claimWithContext(slug, c, {
					...(leaseSec !== undefined ? { leaseSec } : {}),
				});
			}
			const deadline = Date.now() + waitSeconds * 1000;
			while (true) {
				const res = ctx.lanes.claimWithContext(slug, c, {
					...(leaseSec !== undefined ? { leaseSec } : {}),
					allowMissing: true,
				});
				if (res.task || res.context?.laneStatus === "completed") return res;
				const remainingMs = deadline - Date.now();
				if (remainingMs <= 0 || caller.closed.aborted) return res;
				const ev = (await ctx.waiters.add(
					caller,
					c.id,
					"lane",
					slug,
					remainingMs,
					undefined,
					undefined,
					"ready",
				)) as { event?: string };
				if (ev.event === "closed") return res;
				if (ev.event === "timeout") {
					return ctx.lanes.claimWithContext(slug, c, {
						...(leaseSec !== undefined ? { leaseSec } : {}),
						allowMissing: true,
					});
				}
			}
		}
		case "lanes.heartbeat":
			return {
				task: ctx.lanes.heartbeat(
					String(p.taskId ?? ""),
					caller.principal.kind === "agent" ? caller.principal.agentId : null,
					typeof p.leaseSec === "number" ? p.leaseSec : undefined,
				),
			};
		case "lanes.complete": {
			const c = callerIdent(caller, ctx.registry);
			return ctx.lanes.completeWithResult(
				String(p.taskId ?? ""),
				caller.principal.kind === "agent" ? caller.principal.agentId : null,
				typeof p.result === "string" ? p.result : null,
				{
					claimNext: p.claimNext === true,
					ownerName: c.name,
					...(typeof p.leaseSec === "number" ? { leaseSec: p.leaseSec } : {}),
					...(typeof p.commitSha === "string"
						? { commitSha: p.commitSha }
						: {}),
					...(typeof p.branch === "string" ? { branch: p.branch } : {}),
				},
			);
		}
		case "lanes.fail":
			return {
				task: ctx.lanes.fail(
					String(p.taskId ?? ""),
					caller.principal.kind === "agent" ? caller.principal.agentId : null,
					typeof p.error === "string" ? p.error : null,
				),
			};
		case "lanes.requeue":
			return { task: ctx.lanes.requeue(String(p.taskId ?? "")) };
		case "lanes.cancel":
			return { task: ctx.lanes.cancel(String(p.taskId ?? "")) };
		case "schedules.list":
			return { items: ctx.schedules.list() };
		case "schedules.get": {
			const s = ctx.schedules.get(stripSchedule(String(p.id ?? "")));
			if (!s) throw new RpcError("not_found", `No schedule ${p.id}.`);
			return { schedule: s };
		}
		case "schedules.create": {
			const c = callerIdent(caller, ctx.registry);
			return {
				schedule: ctx.schedules.create(
					{
						name: String(p.name ?? ""),
						kind: p.kind === "heartbeat" ? "heartbeat" : "cron",
						...(p.expr !== undefined
							? { expr: p.expr === null ? null : String(p.expr) }
							: {}),
						...(typeof p.intervalSec === "number"
							? { intervalSec: p.intervalSec }
							: {}),
						target: String(p.target ?? ""),
						prompt: String(p.prompt ?? ""),
						...(typeof p.skipIfBusy === "boolean"
							? { skipIfBusy: p.skipIfBusy }
							: {}),
					},
					c,
				),
			};
		}
		case "schedules.update":
			return {
				schedule: ctx.schedules.update(
					stripSchedule(String(p.id ?? "")),
					asSchedulePatch(p),
				),
			};
		case "schedules.pause":
			return {
				schedule: ctx.schedules.pause(stripSchedule(String(p.id ?? ""))),
			};
		case "schedules.resume":
			return {
				schedule: ctx.schedules.resume(stripSchedule(String(p.id ?? ""))),
			};
		case "schedules.trigger":
			return {
				run: await ctx.schedules.trigger(stripSchedule(String(p.id ?? ""))),
			};
		case "schedules.delete":
			ctx.schedules.delete(stripSchedule(String(p.id ?? "")));
			return { ok: true };
		case "schedules.runs":
			return {
				items: ctx.schedules.runs(
					stripSchedule(String(p.id ?? "")),
					clampInt(p.limit, 25, 1, 100),
				),
			};
		case "workflows.list":
			return { items: await ctx.workflows.list() };
		case "workflows.save":
			return {
				workflow: await ctx.workflows.save(
					String(p.name ?? ""),
					String(p.code ?? ""),
				),
			};
		case "workflows.run": {
			const c = callerIdent(caller, ctx.registry);
			return {
				run: await ctx.workflows.run(
					String(p.name ?? ""),
					isRecord(p.args) ? p.args : {},
					{ triggeredBy: c.id },
				),
			};
		}
		case "workflows.runs":
			return {
				items: ctx.workflows.runs(
					typeof p.name === "string" && p.name ? p.name : undefined,
					clampInt(p.limit, 25, 1, 100),
				),
			};
		case "hitl.list":
			return {
				items: ctx.hitl.list({
					...(typeof p.status === "string"
						? { status: p.status as HitlStatus }
						: {}),
					...(typeof p.agentId === "string" ? { agentId: p.agentId } : {}),
					...(typeof p.limit === "number" ? { limit: p.limit } : {}),
				}),
			};
		case "hitl.get": {
			const h = ctx.hitl.get(String(p.id ?? ""));
			if (!h) throw new RpcError("not_found", `No HITL request ${p.id}.`);
			return { request: h };
		}
		case "guardrails.list":
			return { rules: ctx.guardrails.list() };
		case "guardrails.add": {
			if (caller.principal.kind === "agent") {
				throw new RpcError(
					"forbidden",
					"Agents cannot modify command guardrails.",
				);
			}
			return {
				rule: ctx.guardrails.add({
					pattern: String(p.pattern ?? ""),
					match:
						p.match === "contains" || p.match === "regex" ? p.match : "prefix",
					action:
						p.action === "deny" || p.action === "allow" ? p.action : "confirm",
					reason: typeof p.reason === "string" ? p.reason : null,
				}),
			};
		}
		case "guardrails.remove": {
			if (caller.principal.kind === "agent") {
				throw new RpcError(
					"forbidden",
					"Agents cannot modify command guardrails.",
				);
			}
			return { removed: ctx.guardrails.remove(String(p.id ?? "")) };
		}
		default:
			throw new RpcError("unknown_method", `unknown method ${method}`);
	}
}

export async function respondHitlFromApp(
	ctx: ManageRpcCtx,
	user: { login: string; name?: string },
	p: Record<string, unknown>,
): Promise<{ request: HitlRequestInfo }> {
	const id = String(p.id ?? "").trim();
	const cur = ctx.hitl.get(id);
	if (!cur) throw new RpcError("not_found", `No HITL request ${id}.`);
	const dismiss = p.dismiss === true;
	const choiceIds = Array.isArray(p.choiceIds)
		? p.choiceIds.map(String).filter(Boolean)
		: undefined;
	const text = typeof p.text === "string" ? p.text.trim() : "";
	if (!dismiss && !text && !choiceIds?.length) {
		throw new RpcError("bad_request", "Answer requires choiceIds or text.");
	}
	const answer: HitlAnswer | null = dismiss
		? null
		: {
				...(choiceIds?.length ? { choiceIds } : {}),
				...(text ? { text: text.slice(0, 8000) } : {}),
			};
	const resolved = ctx.hitl.resolve(
		id,
		dismiss ? "dismissed" : "answered",
		answer,
	);
	clearAskedIfDone(ctx, resolved.agentId);
	const replyParts: string[] = [];
	if (dismiss) replyParts.push("Dismissed by operator.");
	else {
		if (choiceIds?.length && cur.payload.kind === "choices") {
			const labels = choiceIds.map((cid) =>
				cur.payload.kind === "choices"
					? (cur.payload.options.find((o) => o.id === cid)?.label ?? cid)
					: cid,
			);
			replyParts.push(
				`Selected: ${labels.join(", ")} (${choiceIds.join(", ")})`,
			);
		}
		if (text) replyParts.push(text);
	}
	const sender = ctx.registry.user(user.login, ctx.machine, true, user.name);
	await ctx.mailbox.send(sender, {
		to: `agent:${resolved.agentId}`,
		body: replyParts.join("\n\n") || "Answered.",
		priority: "normal",
		replyTo: resolved.messageId,
		expectReply: false,
	});
	return { request: resolved };
}

export async function releaseHitlSecretFromApp(
	ctx: ManageRpcCtx,
	principal: Principal,
	id: string,
	value: string,
): Promise<{
	request: HitlRequestInfo;
	path: string;
	expiresAt: number;
}> {
	if (principal.kind !== "human") {
		throw new RpcError(
			"forbidden",
			"Only the human operator may release secrets.",
		);
	}
	const cur = ctx.hitl.get(id.trim());
	if (!cur) throw new RpcError("not_found", `No HITL request ${id}.`);
	if (cur.payload.kind !== "secret") {
		throw new RpcError(
			"bad_request",
			`HITL request ${cur.id} is not a secret request.`,
		);
	}
	const ttlSec = cur.payload.ttlSec ?? 300;
	const { path, expiresAt } = await ctx.hitl.releaseSecretToFile(
		cur.payload.name,
		value,
		ttlSec,
	);
	const resolved = ctx.hitl.resolve(cur.id, "answered", {
		secretReleased: {
			name: cur.payload.name,
			path,
			envVar: cur.payload.envVar ?? null,
			expiresAt,
		},
	});
	clearAskedIfDone(ctx, resolved.agentId);
	const sender = ctx.registry.user(
		principal.login,
		ctx.machine,
		true,
		principal.name,
	);
	const envHint = cur.payload.envVar
		? ` Export into ${cur.payload.envVar} if needed.`
		: "";
	await ctx.mailbox.send(sender, {
		to: `agent:${resolved.agentId}`,
		body: `Secret "${cur.payload.name}" released to 0600 file: ${path} (expires in ${ttlSec}s). Read directly from that path; do not echo its contents.${envHint}`,
		priority: "normal",
		replyTo: resolved.messageId,
		expectReply: false,
	});
	return { request: resolved, path, expiresAt };
}

export function clearAskedIfDone(ctx: ManageRpcCtx, agentId: string) {
	if (ctx.hitl.latestPendingForAgent(agentId)) return;
	if (ctx.registry.needsYou(agentId)?.reason === "asked") {
		ctx.registry.setNeedsYou(agentId, null);
	}
}

export async function manageLanesFromApp(
	ctx: ManageRpcCtx,
	user: { login: string },
	p: Record<string, unknown>,
) {
	const caller = { id: `user:${user.login}`, name: user.login };
	const action = String(p.action ?? "");
	switch (action) {
		case "create":
			return ctx.lanes.create(
				{
					slug: stripLane(String(p.slug ?? "")),
					title: String(p.title ?? ""),
					...(p.goal !== undefined
						? { goal: p.goal === null ? null : String(p.goal) }
						: {}),
					...(p.roomSlug !== undefined
						? {
								roomSlug:
									p.roomSlug === null ? null : stripRoom(String(p.roomSlug)),
							}
						: {}),
					...(p.contract !== undefined
						? {
								contract: p.contract === null ? null : String(p.contract),
							}
						: {}),
					...(Array.isArray(p.tasks) ? { tasks: asTaskInputs(p.tasks) } : {}),
				} satisfies LaneCreateParams,
				caller,
			);
		case "add_tasks":
			return ctx.lanes.addTasks(
				stripLane(String(p.slug ?? "")),
				asTaskInputs(p.tasks),
			);
		case "claim":
			return ctx.lanes.claimWithContext(
				stripLane(String(p.slug ?? "")),
				caller,
				{
					...(typeof p.leaseSec === "number" ? { leaseSec: p.leaseSec } : {}),
				},
			);
		case "heartbeat":
			return {
				task: ctx.lanes.heartbeat(
					String(p.taskId ?? ""),
					null,
					typeof p.leaseSec === "number" ? p.leaseSec : undefined,
				),
			};
		case "complete":
			return ctx.lanes.completeWithResult(
				String(p.taskId ?? ""),
				null,
				typeof p.result === "string" ? p.result : null,
				{
					claimNext: p.claimNext === true,
					ownerName: caller.name,
					...(typeof p.leaseSec === "number" ? { leaseSec: p.leaseSec } : {}),
					...(typeof p.commitSha === "string"
						? { commitSha: p.commitSha }
						: {}),
					...(typeof p.branch === "string" ? { branch: p.branch } : {}),
				},
			);
		case "fail":
			return {
				task: ctx.lanes.fail(
					String(p.taskId ?? ""),
					null,
					typeof p.error === "string" ? p.error : null,
				),
			};
		case "requeue":
			return { task: ctx.lanes.requeue(String(p.taskId ?? "")) };
		case "cancel":
			return { task: ctx.lanes.cancel(String(p.taskId ?? "")) };
		default:
			throw new RpcError("bad_request", `Unknown lane action "${action}".`);
	}
}

export async function manageSchedulesFromApp(
	ctx: ManageRpcCtx,
	user: { login: string },
	p: Record<string, unknown>,
) {
	const caller = { id: `user:${user.login}` };
	const action = String(p.action ?? "");
	switch (action) {
		case "create":
			return {
				schedule: ctx.schedules.create(
					{
						name: String(p.name ?? ""),
						kind: p.kind === "heartbeat" ? "heartbeat" : "cron",
						...(p.expr !== undefined
							? { expr: p.expr === null ? null : String(p.expr) }
							: {}),
						...(typeof p.intervalSec === "number"
							? { intervalSec: p.intervalSec }
							: {}),
						target: String(p.target ?? ""),
						prompt: String(p.prompt ?? ""),
						...(typeof p.skipIfBusy === "boolean"
							? { skipIfBusy: p.skipIfBusy }
							: {}),
					} satisfies ScheduleCreateParams,
					caller,
				),
			};
		case "update":
			return {
				schedule: ctx.schedules.update(
					stripSchedule(String(p.id ?? "")),
					asSchedulePatch(p),
				),
			};
		case "pause":
			return {
				schedule: ctx.schedules.pause(stripSchedule(String(p.id ?? ""))),
			};
		case "resume":
			return {
				schedule: ctx.schedules.resume(stripSchedule(String(p.id ?? ""))),
			};
		case "trigger":
			return {
				run: await ctx.schedules.trigger(stripSchedule(String(p.id ?? ""))),
			};
		case "delete":
			ctx.schedules.delete(stripSchedule(String(p.id ?? "")));
			return { ok: true };
		default:
			throw new RpcError("bad_request", `Unknown schedule action "${action}".`);
	}
}

export async function manageWorkflowsFromApp(
	ctx: ManageRpcCtx,
	user: { login: string },
	p: Record<string, unknown>,
): Promise<{ workflow?: WorkflowInfo; run?: WorkflowRunInfo }> {
	if (p.action === "save") {
		return {
			workflow: await ctx.workflows.save(
				String(p.name ?? ""),
				String(p.code ?? ""),
			),
		};
	}
	return {
		run: await ctx.workflows.run(
			String(p.name ?? ""),
			isRecord(p.args) ? p.args : {},
			{ triggeredBy: `user:${user.login}` },
		),
	};
}

const stripLane = (s: string) => (s.startsWith("lane:") ? s.slice(5) : s);
const stripRoom = (s: string) => (s.startsWith("room:") ? s.slice(5) : s);
const stripSchedule = (s: string) =>
	s.startsWith("schedule:") ? s.slice(9) : s;

export function isRecord(v: unknown): v is Record<string, unknown> {
	return !!v && typeof v === "object" && !Array.isArray(v);
}

function callerIdent(
	caller: Caller,
	registry: Registry,
): { id: string; name: string } {
	if (caller.principal.kind === "agent") {
		const self = registry.self(caller);
		return { id: self.id, name: self.name };
	}
	if (caller.principal.kind === "human") {
		return {
			id: `user:${caller.principal.login}`,
			name: caller.principal.login,
		};
	}
	const op = registry.operator();
	return { id: op.id, name: op.name };
}

function asTaskInputs(raw: unknown): LaneTaskInput[] {
	if (!Array.isArray(raw))
		throw new RpcError("bad_request", "tasks must be an array.");
	return raw.map((item) => {
		if (!isRecord(item))
			throw new RpcError("bad_request", "each task must be an object.");
		return {
			...(typeof item.id === "string" && item.id ? { id: item.id } : {}),
			title: String(item.title ?? ""),
			...(typeof item.description === "string" || item.description === null
				? { description: item.description }
				: {}),
			...(typeof item.priority === "number" ? { priority: item.priority } : {}),
			...(Array.isArray(item.deps) ? { deps: item.deps.map(String) } : {}),
			...(Array.isArray(item.files) ? { files: item.files.map(String) } : {}),
			...(typeof item.maxAttempts === "number"
				? { maxAttempts: item.maxAttempts }
				: {}),
		};
	});
}

function asSchedulePatch(p: Record<string, unknown>): ScheduleUpdateParams {
	return {
		...(typeof p.name === "string" ? { name: p.name } : {}),
		...(p.expr !== undefined
			? { expr: p.expr === null ? null : String(p.expr) }
			: {}),
		...(typeof p.intervalSec === "number"
			? { intervalSec: p.intervalSec }
			: {}),
		...(typeof p.target === "string" ? { target: p.target } : {}),
		...(typeof p.prompt === "string" ? { prompt: p.prompt } : {}),
		...(typeof p.skipIfBusy === "boolean" ? { skipIfBusy: p.skipIfBusy } : {}),
	};
}
