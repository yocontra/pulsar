import { parseAddress } from "../../address.ts";
import type {
	HitlAnswer,
	HitlRequestInfo,
	HitlStatus,
	LaneBlockedKind,
	LaneTaskInput,
	MessageProvenance,
	RoomKind,
	RoomRole,
	ScheduleUpdateParams,
	WatcherFilter,
} from "../../http/wire.ts";
import { fail } from "../../rpc.ts";
import type { Agent, Priority } from "../../types.ts";
import type { Caller, Principal } from "../caller.ts";
import { listForgeIssues } from "../forges.ts";
import type { PulsarService } from "../index.ts";
import type { Registry } from "../registry.ts";
import {
	clampInt,
	defined,
	isRecord,
	optBool,
	optNullableStr,
	optNum,
	optStr,
	optStrOrNull,
	optStrs,
	resolveAgentOrSubagent,
} from "../util.ts";
import type { WatchersService } from "../watchers.ts";
import { detectRepoScripts } from "../workspace-detect.ts";

const stripPrefix = (s: string, prefix: string) =>
	s.startsWith(prefix) ? s.slice(prefix.length) : s;
const stripLane = (s: string) => stripPrefix(s, "lane:");
const stripRoom = (s: string) => stripPrefix(s, "room:");
const stripSchedule = (s: string) => stripPrefix(s, "schedule:");
const str = (v: unknown) => String(v ?? "");
const reqAgentId = (c: Caller) =>
	c.principal.kind === "agent" ? c.principal.agentId : null;
const optRoomKind = (v: unknown): RoomKind | undefined =>
	v === "room" || v === "swarm" || v === "committee" ? v : undefined;
const optPriority = (v: unknown): Priority | undefined =>
	v === "urgent" || v === "normal" || v === "fyi" ? v : undefined;

export function parseAgentAddr(rawAgent: string, opName: string): string {
	const addr = parseAddress(rawAgent);
	if (addr.kind !== "agent")
		fail(
			"bad_request",
			`${opName} requires an agent:<name-or-id> address, got "${rawAgent}".`,
		);
	return addr.target;
}

function resolveAgentAddr(
	registry: Registry,
	caller: Caller,
	rawAgent: string,
	opName: string,
) {
	const target = parseAgentAddr(rawAgent, opName);
	const sender =
		caller.principal.kind === "agent"
			? registry.self(caller)
			: registry.operator();
	return registry.resolveAgentAddress(target, sender)[0];
}

function requireHuman(caller: Caller, msg: string) {
	if (caller.principal.kind === "agent") fail("forbidden", msg);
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

function optStrMap(v: unknown): Record<string, string> | undefined {
	if (!isRecord(v)) return undefined;
	const out: Record<string, string> = {};
	for (const [k, val] of Object.entries(v)) {
		if (typeof val === "string") out[k] = val;
	}
	return Object.keys(out).length > 0 ? out : undefined;
}

function optProvenance(v: unknown): MessageProvenance | undefined {
	if (!isRecord(v) || typeof v.actor !== "string" || !v.actor.trim())
		return undefined;
	const actor = v.actor.trim();
	const via = optNullableStr(v.via);
	const source = optNullableStr(v.source);
	if (
		actor.toLowerCase().startsWith("watcher:") ||
		via?.toLowerCase().startsWith("watcher:") ||
		source?.toLowerCase().startsWith("watcher:")
	) {
		fail(
			"forbidden",
			'Reserved provenance prefix "watcher:" cannot be set by callers.',
		);
	}
	return {
		actor,
		...defined({
			via,
			source,
		}),
	};
}

function optClaimAuth(p: Record<string, unknown>) {
	return defined({
		epoch: typeof p.epoch === "number" ? Math.trunc(p.epoch) : undefined,
		token: optStr(p.token),
	});
}

function requireWatchers(s: PulsarService): WatchersService {
	const w = (s as PulsarService & { watchers?: WatchersService }).watchers;
	if (!w) fail("unsupported", "Watchers service is not initialized.");
	return w;
}

function asTaskInputs(raw: unknown): LaneTaskInput[] {
	if (!Array.isArray(raw)) fail("bad_request", "tasks must be an array.");
	return raw.map((item) => {
		if (!isRecord(item)) fail("bad_request", "each task must be an object.");
		return {
			title: String(item.title ?? ""),
			...defined({
				id: typeof item.id === "string" && item.id ? item.id : undefined,
				description: optNullableStr(item.description),
				priority: optNum(item.priority),
				deps: optStrs(item.deps),
				files: optStrs(item.files),
				maxAttempts: optNum(item.maxAttempts),
				labels: optStrMap(item.labels),
			}),
		};
	});
}

function asSchedulePatch(p: Record<string, unknown>): ScheduleUpdateParams {
	return defined({
		name: optStr(p.name),
		expr: optStrOrNull(p.expr),
		intervalSec: optNum(p.intervalSec),
		target: optStr(p.target),
		prompt: optStr(p.prompt),
		skipIfBusy: optBool(p.skipIfBusy),
	});
}

type ManageHandler = (
	service: PulsarService,
	caller: Caller,
	p: Record<string, unknown>,
) => unknown | Promise<unknown>;

const taskAct =
	(fn: "requeue" | "cancel"): ManageHandler =>
	(s, _c, p) => ({ task: s.lanes[fn](str(p.taskId)) });

const schedAct =
	(fn: "pause" | "resume"): ManageHandler =>
	(s, _c, p) => ({ schedule: s.schedules[fn](stripSchedule(str(p.id))) });

const FORGE_PROVIDERS = new Set(["github", "gitlab", "linear", "jira"]);
const CONTROL_POLICIES = new Set(["confirm", "auto-owned", "deny"]);

const MANAGE_HANDLERS: Record<string, ManageHandler> = {
	"checkpoints.list": (s, c, p) => {
		const rawAgent = String(p.agent ?? "");
		const found = resolveAgentAddr(s.registry, c, rawAgent, "checkpoints.list");
		if (!found) fail("not_found", `No agent matches "${rawAgent}".`);
		return s.agentCheckpoints(found.id, c.principal);
	},
	"git.why": (s, c, p) =>
		s.gitWhy(String(p.sha ?? ""), optStr(p.repoRoot), c.principal),
	"fleet.status": (s, c) => s.fleetStatus(c.principal),
	"rooms.list": (s, _c, p) => ({
		items: s.rooms.list(p.includeArchived === true),
	}),
	"rooms.get": (s, c, p) =>
		s.rooms.get(String(p.slug ?? ""), {
			...defined({
				sinceSeq:
					typeof p.sinceSeq === "number" ? Math.trunc(p.sinceSeq) : undefined,
			}),
			limit: clampInt(p.limit, 100, 1, 200),
			markRead: p.markRead !== false,
			readerId: s.roomSender(c.principal).id,
		}),
	"rooms.create": async (s, c, p) => ({
		room: await s.rooms.createOrUpdate(s.roomSender(c.principal), {
			slug: String(p.slug ?? ""),
			...defined({
				title: optStr(p.title),
				goal: optNullableStr(p.goal),
				kind: optRoomKind(p.kind),
				members: optStrs(p.members),
			}),
		}),
	}),
	"rooms.post": (s, c, p) =>
		s.rooms.post(s.roomSender(c.principal), String(p.slug ?? ""), {
			body: String(p.body ?? ""),
			...defined({
				title: optStr(p.title),
				goal: optNullableStr(p.goal),
				kind: optRoomKind(p.kind),
				members: optStrs(p.members),
				priority: optPriority(p.priority),
				pinned: optBool(p.pinned),
				replyTo: optNullableStr(p.replyTo),
				afterSeq:
					typeof p.afterSeq === "number" ? Math.trunc(p.afterSeq) : undefined,
				idempotencyKey: optNullableStr(p.idempotencyKey),
				provenance: optProvenance(p.provenance),
				labels: optStrMap(p.labels),
			}),
		}),
	"rooms.join": async (s, c, p) => ({
		room: await s.rooms.join(
			s.roomSender(c.principal),
			String(p.slug ?? ""),
			String(p.member ?? ""),
			(p.role as RoomRole | null | undefined) ?? undefined,
		),
	}),
	"rooms.leave": (s, _c, p) => ({
		room: s.rooms.leave(String(p.slug ?? ""), String(p.memberId ?? "")),
	}),
	"rooms.pin": (s, _c, p) => ({
		roomMessage: s.rooms.pin(
			String(p.slug ?? ""),
			String(p.msgId ?? ""),
			p.pinned !== false,
		),
	}),
	"rooms.archive": (s, _c, p) => ({
		room: s.rooms.archive(String(p.slug ?? ""), p.archived !== false),
	}),
	"rooms.committee": (s, c, p) =>
		s.rooms.startCommittee(s.roomSender(c.principal), {
			topic: String(p.topic ?? ""),
			...defined({
				slug: optStr(p.slug),
				title: optStr(p.title),
				agentIds: optStrs(p.agentIds),
			}),
		}),
	"rooms.advisor": (s, c, p) =>
		s.rooms.startAdvisor(s.roomSender(c.principal), {
			question: String(p.question ?? ""),
			...defined({
				targetAgentId: optStr(p.targetAgentId),
				advisorId: optStr(p.advisorId),
				slug: optStr(p.slug),
				title: optStr(p.title),
			}),
		}),
	"agent.attach_info": (s, c, p) =>
		s.attachInfo(String(p.agent ?? ""), c.principal),
	"git.suggest": (s, c, p) =>
		s.suggestGit(c.principal, str(p.agent), {
			kind: p.kind === "pr" ? "pr" : "commit",
			...defined({ files: optStrs(p.files) }),
		}),
	"settings.integrations.read": (s) => s.integrationsStatus(),
	"forges.issues": (_s, _c, p) =>
		listForgeIssues({
			cwd: typeof p.cwd === "string" && p.cwd.trim() ? p.cwd.trim() : null,
			provider: FORGE_PROVIDERS.has(p.provider as string)
				? (p.provider as "github" | "gitlab" | "linear" | "jira")
				: "all",
			...defined({ query: optStr(p.query), limit: optNum(p.limit) }),
		}),
	"scripts.list": async (s, c, p) => {
		const found = resolveAgentAddr(s.registry, c, str(p.agent), "scripts.list");
		return { scripts: found?.cwd ? await detectRepoScripts(found.cwd) : [] };
	},
	"scripts.exec": (s, c, p) => {
		requireHuman(c, "Agents cannot run arbitrary scripts directly over RPC.");
		const target = parseAgentAddr(str(p.agent), "scripts.exec");
		const found = s.registry.resolveAgentAddress(
			target,
			s.registry.operator(),
		)[0];
		if (!found?.cwd) fail("not_found", "Agent workspace folder is unknown.");
		return s.execRepoScript(found.cwd, str(p.scriptId));
	},
	"profiles.list": (s) => ({ profiles: s.store.listProfiles() }),
	"profiles.save": (s, c, p) => {
		requireHuman(c, "Agents cannot modify saved profiles.");
		const name = str(p.name).trim();
		if (!name) fail("bad_request", "Profile name is required.");
		return {
			profile: s.store.upsertProfile({
				...(typeof p.id === "string" && p.id ? { id: p.id } : {}),
				name,
				harness: optStr(p.harness) ?? null,
				model: optStr(p.model) ?? null,
				effort: optStr(p.effort) ?? null,
				mode: optStr(p.mode) ?? null,
				worktree: p.worktree === true,
				copyEnv: p.copyEnv !== false,
				tags: optStrs(p.tags) ?? [],
				promptPrefix: optStr(p.promptPrefix) ?? null,
				setupCmd: optStr(p.setupCmd) ?? null,
			}),
		};
	},
	"profiles.delete": (s, c, p) => {
		requireHuman(c, "Agents cannot delete saved profiles.");
		return { deleted: s.store.deleteProfile(String(p.id ?? p.name ?? "")) };
	},
	"settings.control_policy": (s, c, p) => {
		if (p.policy !== undefined) {
			requireHuman(c, "Agents cannot change the control policy.");
			if (!CONTROL_POLICIES.has(p.policy as string))
				fail(
					"bad_request",
					'policy must be "confirm", "auto-owned", or "deny".',
				);
			s.store.setAgentControlPolicy(
				p.policy as "confirm" | "auto-owned" | "deny",
			);
		}
		return { policy: s.store.getAgentControlPolicy() };
	},
	shutdown: (s) => {
		if (s.serviceMode)
			fail(
				"service_mode",
				"this daemon runs as a service; stop it with launchctl or systemctl",
			);
		s.shutdown();
		return { ok: true };
	},
	"lanes.list": (s, _c, p) => ({
		items: s.lanes.list({ includeArchived: p.includeArchived === true }),
	}),
	"lanes.get": (s, _c, p) =>
		s.lanes.get(stripLane(str(p.slug))) ??
		fail("not_found", `No lane ${p.slug}.`),
	"lanes.create": (s, c, p) =>
		s.lanes.create(
			{
				slug: stripLane(str(p.slug)),
				title: str(p.title),
				...defined({
					goal: optStrOrNull(p.goal),
					roomSlug:
						p.roomSlug === undefined || p.roomSlug === null
							? (p.roomSlug as undefined | null)
							: stripRoom(String(p.roomSlug)),
					contract: optStrOrNull(p.contract),
					tasks: Array.isArray(p.tasks) ? asTaskInputs(p.tasks) : undefined,
				}),
			},
			callerIdent(c, s.registry),
		),
	"lanes.add_tasks": (s, c, p) =>
		s.lanes.addTasks(
			stripLane(str(p.slug)),
			asTaskInputs(p.tasks),
			callerIdent(c, s.registry),
		),
	"lanes.claim": async (s, c, p) => {
		const ident = callerIdent(c, s.registry);
		const slug = stripLane(str(p.slug));
		const leaseSec = optNum(p.leaseSec);
		const label = optStrMap(p.label);
		const from = optStrs(p.from);
		const waitSeconds =
			typeof p.waitSeconds === "number"
				? clampInt(p.waitSeconds, 0, 0, 300)
				: 0;
		const claimOpts = defined({ leaseSec, label, from });
		if (waitSeconds <= 0)
			return s.lanes.claimWithContext(slug, ident, claimOpts);
		const deadline = Date.now() + waitSeconds * 1000;
		const waitClaimOpts = { ...claimOpts, allowMissing: true };
		while (true) {
			const res = s.lanes.claimWithContext(slug, ident, waitClaimOpts);
			if (res.task || res.context?.laneStatus === "completed") return res;
			const remainingMs = deadline - Date.now();
			if (remainingMs <= 0 || c.closed.aborted) return res;
			const ev = (await s.waiters.add(
				c,
				ident.id,
				"lane",
				slug,
				remainingMs,
				undefined,
				undefined,
				"ready",
			)) as { event?: string };
			if (ev.event === "closed") return res;
			if (ev.event === "timeout")
				return s.lanes.claimWithContext(slug, ident, waitClaimOpts);
		}
	},
	"lanes.heartbeat": (s, c, p) => ({
		task: s.lanes.heartbeat(
			str(p.taskId),
			reqAgentId(c),
			optNum(p.leaseSec),
			optClaimAuth(p),
		),
	}),
	"lanes.complete": (s, c, p) =>
		s.lanes.completeWithResult(
			str(p.taskId),
			reqAgentId(c),
			optStr(p.result) ?? null,
			{
				claimNext: p.claimNext === true,
				ownerName: callerIdent(c, s.registry).name,
				...defined({
					leaseSec: optNum(p.leaseSec),
					commitSha: optStr(p.commitSha),
					branch: optStr(p.branch),
					epoch: typeof p.epoch === "number" ? Math.trunc(p.epoch) : undefined,
					token: optStr(p.token),
					label: optStrMap(p.label),
					from: optStrs(p.from),
				}),
			},
		),
	"lanes.fail": (s, c, p) => ({
		task: s.lanes.fail(
			str(p.taskId),
			reqAgentId(c),
			optStr(p.error) ?? null,
			optClaimAuth(p),
		),
	}),
	"lanes.release": (s, c, p) => ({
		task: s.lanes.release(str(p.taskId), reqAgentId(c), optClaimAuth(p)),
	}),
	"lanes.block": (s, c, p) => ({
		task: s.lanes.block(str(p.taskId), reqAgentId(c), {
			reason: optStr(p.reason) ?? "blocked",
			...defined({
				kind: optStr(p.kind) as LaneBlockedKind | undefined,
				epoch: typeof p.epoch === "number" ? Math.trunc(p.epoch) : undefined,
				token: optStr(p.token),
			}),
		}),
	}),
	"lanes.unblock": (s, _c, p) => ({
		task: s.lanes.unblock(str(p.taskId)),
	}),
	"lanes.reopen": (s, _c, p) => ({
		task: s.lanes.reopen(str(p.taskId)),
	}),
	"lanes.requeue": taskAct("requeue"),
	"lanes.cancel": taskAct("cancel"),
	"watchers.list": (s) => ({ items: requireWatchers(s).list() }),
	"watchers.get": (s, _c, p) => ({
		watcher:
			requireWatchers(s).get(str(p.id)) ??
			fail("not_found", `No watcher ${p.id}.`),
	}),
	"watchers.create": (s, c, p) => ({
		watcher: requireWatchers(s).create(
			{
				name: str(p.name),
				filter: (isRecord(p.filter) ? p.filter : {}) as WatcherFilter,
				target: str(p.target),
				prompt: str(p.prompt),
				...defined({ cooldownSec: optNum(p.cooldownSec) }),
			},
			callerIdent(c, s.registry),
		),
	}),
	"watchers.update": (s, _c, p) => ({
		watcher: requireWatchers(s).update(
			str(p.id),
			defined({
				name: optStr(p.name),
				filter: isRecord(p.filter) ? (p.filter as WatcherFilter) : undefined,
				target: optStr(p.target),
				prompt: optStr(p.prompt),
				cooldownSec: optNum(p.cooldownSec),
			}),
		),
	}),
	"watchers.pause": (s, _c, p) => ({
		watcher: requireWatchers(s).pause(str(p.id)),
	}),
	"watchers.resume": (s, _c, p) => ({
		watcher: requireWatchers(s).resume(str(p.id)),
	}),
	"watchers.delete": (s, _c, p) => {
		requireWatchers(s).delete(str(p.id));
		return { ok: true };
	},
	"watchers.runs": (s, _c, p) => ({
		items: requireWatchers(s).runs(str(p.id), clampInt(p.limit, 25, 1, 100)),
	}),
	"schedules.list": (s) => ({ items: s.schedules.list() }),
	"schedules.get": (s, _c, p) => ({
		schedule:
			s.schedules.get(stripSchedule(str(p.id))) ??
			fail("not_found", `No schedule ${p.id}.`),
	}),
	"schedules.create": (s, c, p) => ({
		schedule: s.schedules.create(
			{
				name: String(p.name ?? ""),
				kind: p.kind === "heartbeat" ? "heartbeat" : "cron",
				target: String(p.target ?? ""),
				prompt: String(p.prompt ?? ""),
				...defined({
					expr: optStrOrNull(p.expr),
					intervalSec: optNum(p.intervalSec),
					skipIfBusy: optBool(p.skipIfBusy),
				}),
			},
			callerIdent(c, s.registry),
		),
	}),
	"schedules.update": (s, _c, p) => ({
		schedule: s.schedules.update(stripSchedule(str(p.id)), asSchedulePatch(p)),
	}),
	"schedules.pause": schedAct("pause"),
	"schedules.resume": schedAct("resume"),
	"schedules.trigger": async (s, _c, p) => ({
		run: await s.schedules.trigger(stripSchedule(str(p.id))),
	}),
	"schedules.delete": (s, _c, p) => {
		s.schedules.delete(stripSchedule(str(p.id)));
		return { ok: true };
	},
	"schedules.runs": (s, _c, p) => ({
		items: s.schedules.runs(
			stripSchedule(str(p.id)),
			clampInt(p.limit, 25, 1, 100),
		),
	}),
	"workflows.list": async (s) => ({ items: await s.workflows.list() }),
	"workflows.save": async (s, _c, p) => ({
		workflow: await s.workflows.save(str(p.name), str(p.code)),
	}),
	"workflows.run": async (s, c, p) => ({
		run: await s.workflows.run(str(p.name), isRecord(p.args) ? p.args : {}, {
			triggeredBy: callerIdent(c, s.registry).id,
		}),
	}),
	"workflows.runs": (s, _c, p) => ({
		items: s.workflows.runs(
			typeof p.name === "string" && p.name ? p.name : undefined,
			clampInt(p.limit, 25, 1, 100),
		),
	}),
	"hitl.list": (s, _c, p) => ({
		items: s.hitl.list(
			defined({
				status: optStr(p.status) as HitlStatus | undefined,
				agentId: optStr(p.agentId),
				limit: optNum(p.limit),
			}),
		),
	}),
	"hitl.get": (s, _c, p) => ({
		request:
			s.hitl.get(str(p.id)) ?? fail("not_found", `No HITL request ${p.id}.`),
	}),
	"guardrails.list": (s) => ({ rules: s.guardrails.list() }),
	"guardrails.add": (s, c, p) => {
		requireHuman(c, "Agents cannot modify command guardrails.");
		return {
			rule: s.guardrails.add({
				pattern: str(p.pattern),
				match:
					p.match === "contains" || p.match === "regex" ? p.match : "prefix",
				action:
					p.action === "deny" || p.action === "allow" ? p.action : "confirm",
				reason: optStr(p.reason) ?? null,
			}),
		};
	},
	"guardrails.remove": (s, c, p) => {
		requireHuman(c, "Agents cannot modify command guardrails.");
		return { removed: s.guardrails.remove(str(p.id)) };
	},
};

export const APP_LANE_ACTIONS = new Set([
	"create",
	"add_tasks",
	"claim",
	"heartbeat",
	"complete",
	"fail",
	"release",
	"block",
	"unblock",
	"reopen",
	"requeue",
	"cancel",
]);
export const APP_SCHED_ACTIONS = new Set([
	"create",
	"update",
	"pause",
	"resume",
	"trigger",
	"delete",
]);

export function hasManageMethod(method: string): boolean {
	return Object.hasOwn(MANAGE_HANDLERS, method);
}

export async function handleManageRpc(
	service: PulsarService,
	method: string,
	caller: Caller,
	p: Record<string, unknown>,
): Promise<unknown> {
	const handler = MANAGE_HANDLERS[method];
	if (!handler) fail("unknown_method", `unknown method ${method}`);
	return await handler(service, caller, p);
}

function hitlSender(
	service: PulsarService,
	user: { login: string; name?: string },
) {
	return service.registry.user(user.login, service.machine, true, user.name);
}

async function resolveAndSendHitl(
	service: PulsarService,
	user: { login: string; name?: string },
	id: string,
	status: "answered" | "dismissed",
	answer: HitlAnswer | null,
	body: string,
	taskAction?: () => void,
): Promise<HitlRequestInfo> {
	const sender = hitlSender(service, user);
	// The answer has an effect without the agent: a dismissal or a task change.
	const agentOptional = status === "dismissed" || !!taskAction;
	if (!agentOptional) await requireHitlAgent(service, sender, id);
	const resolved = service.hitl.resolve(id, status, answer);
	taskAction?.();
	clearAskedIfDone(service, resolved.agentId);
	// A lane task card has no message to reply to.
	const parent = service.store.getMessage(resolved.messageId);
	try {
		await service.mailbox.send(sender, {
			to: `agent:${resolved.agentId}`,
			body: parent ? body : `${resolved.body}\n\n${body}`,
			priority: "normal",
			replyTo: parent?.id ?? null,
			expectReply: false,
		});
	} catch (e) {
		if (!agentOptional) throw e;
	}
	return resolved;
}

async function requireHitlAgent(
	service: PulsarService,
	sender: Agent,
	id: string,
) {
	const cur = service.hitl.get(id);
	if (cur?.status !== "pending") return;
	const targets = await resolveAgentOrSubagent(
		service.store,
		service.registry,
		(child) => service.subagents.resolveLocalTarget(child),
		cur.agentId,
		sender,
	);
	if (!targets.length)
		fail(
			"no_recipients",
			`${cur.agentName} is not running, so it cannot get the answer. The request stays open.`,
		);
}

function laneTaskAction(
	service: PulsarService,
	hitlId: string,
	choiceIds: string[] | undefined,
): (() => void) | undefined {
	if (!choiceIds?.length) return undefined;
	const task = service.store.getLaneTaskByHitl(hitlId);
	if (!task) return undefined;
	const [choice] = choiceIds;
	if (choiceIds.length !== 1 || (choice !== "unblock" && choice !== "cancel"))
		fail("bad_request", 'Choose "unblock" or "cancel" for a lane task.');
	if (task.status !== "blocked")
		fail("conflict", `Task ${task.id} is ${task.status}, not blocked.`);
	return () => void service.lanes[choice](task.id);
}

export async function respondHitlFromApp(
	service: PulsarService,
	user: { login: string; name?: string },
	p: Record<string, unknown>,
): Promise<{ request: HitlRequestInfo }> {
	const id = String(p.id ?? "").trim();
	const cur = service.hitl.get(id);
	if (!cur) fail("not_found", `No HITL request ${id}.`);
	const dismiss = p.dismiss === true;
	const choiceIds = Array.isArray(p.choiceIds)
		? p.choiceIds.map(String).filter(Boolean)
		: undefined;
	const text = typeof p.text === "string" ? p.text.trim() : "";
	if (!dismiss && !text && !choiceIds?.length)
		fail("bad_request", "Answer requires choiceIds or text.");
	const answer: HitlAnswer | null = dismiss
		? null
		: {
				...(choiceIds?.length ? { choiceIds } : {}),
				...(text ? { text: text.slice(0, 8000) } : {}),
			};
	const replyParts: string[] = [];
	if (dismiss) replyParts.push("Dismissed by operator.");
	else {
		if (choiceIds?.length && cur.payload.kind === "choices") {
			const opts = cur.payload.options;
			const labels = choiceIds.map(
				(cid) => opts.find((o) => o.id === cid)?.label ?? cid,
			);
			replyParts.push(
				`Selected: ${labels.join(", ")} (${choiceIds.join(", ")})`,
			);
		}
		if (text) replyParts.push(text);
	}
	return {
		request: await resolveAndSendHitl(
			service,
			user,
			id,
			dismiss ? "dismissed" : "answered",
			answer,
			replyParts.join("\n\n") || "Answered.",
			dismiss ? undefined : laneTaskAction(service, id, choiceIds),
		),
	};
}

export async function releaseHitlSecretFromApp(
	service: PulsarService,
	principal: Principal,
	id: string,
	value: string,
): Promise<{ request: HitlRequestInfo; path: string; expiresAt: number }> {
	if (principal.kind !== "human")
		fail("forbidden", "Only the human operator may release secrets.");
	const cur = service.hitl.get(id.trim());
	if (!cur) fail("not_found", `No HITL request ${id}.`);
	if (cur.payload.kind !== "secret")
		fail("bad_request", `HITL request ${cur.id} is not a secret request.`);
	service.hitl.requirePending(cur);
	await requireHitlAgent(service, hitlSender(service, principal), cur.id);
	const ttlSec = cur.payload.ttlSec ?? 300;
	const { path, expiresAt } = await service.hitl.releaseSecretToFile(
		cur.payload.name,
		value,
		ttlSec,
	);
	const envHint = cur.payload.envVar
		? ` Export into ${cur.payload.envVar} if needed.`
		: "";
	const resolved = await resolveAndSendHitl(
		service,
		principal,
		cur.id,
		"answered",
		{
			secretReleased: {
				name: cur.payload.name,
				path,
				envVar: cur.payload.envVar ?? null,
				expiresAt,
			},
		},
		`Secret "${cur.payload.name}" released to 0600 file: ${path} (expires in ${ttlSec}s). Read directly from that path; do not echo its contents.${envHint}`,
	).catch(async (e) => {
		const answer = service.hitl.get(cur.id)?.answer;
		if (answer?.secretReleased?.path !== path)
			await service.hitl.discardSecretFile(path);
		throw e;
	});
	return { request: resolved, path, expiresAt };
}

export function clearAskedIfDone(service: PulsarService, agentId: string) {
	if (service.hitl.latestPendingForAgent(agentId)) return;
	if (service.registry.needsYou(agentId)?.reason === "asked")
		service.registry.setNeedsYou(agentId, null);
}
