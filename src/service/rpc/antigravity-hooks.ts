import { gitInfoAsync } from "../../git.ts";
import { codexThreadIdentity } from "../../harnesses/codex-child-ident.ts";
import { driverFor } from "../../harnesses/index.ts";
import { opencodeSessionIdentity } from "../../harnesses/opencode-ident.ts";
import { processStart } from "../../processes.ts";
import { RpcError } from "../../rpc.ts";
import type { Store } from "../../store.ts";
import type { Agent, PublicAgent, Registration } from "../../types.ts";
import { agentIdOf, type Caller } from "../caller.ts";
import type { ClaudeChildHooks } from "../claude-child-hooks.ts";
import type { Deliveries } from "../delivery.ts";
import type { EventBus } from "../events.ts";
import type { Interrupts } from "../interrupts.ts";
import { SUB_MARK } from "../pool.ts";
import type { Registry } from "../registry.ts";
import type { Router } from "../router.ts";
import type { Sessions } from "../sessions.ts";
import type { Subagents } from "../subagents.ts";
import { toPublic } from "../util.ts";
import type { Waiters } from "../waiters.ts";

export interface AntigravityHooksCtx {
	store: Store;
	registry: Registry;
	sessions: Sessions;
	events: EventBus;
	router: Router;
	deliveries: Deliveries;
	subagents: Subagents;
	waiters: Waiters;
	claudeChildHooks: ClaudeChildHooks;
	interrupts: Interrupts;
	readonly isStopped: boolean;
	publicAgent(agent: Agent): PublicAgent;
	registerAgent(caller: Caller, reg: Registration): Agent;
}

export async function bindAntigravityChildWakeRpc(
	ctx: AntigravityHooksCtx,
	caller: Caller,
	reg: Registration,
): Promise<Agent> {
	const rootId = reg.meta?.nativeRootSessionId;
	const birth = reg.meta?.nativeWakeBirth;
	const sessionId = reg.sessionId;
	const pid = reg.pid;
	const refused = () =>
		new RpcError(
			"forbidden",
			"Antigravity did not verify this child wake process.",
		);
	if (
		reg.harness !== "antigravity" ||
		reg.role !== "wake" ||
		!caller.nativeWakeOnly ||
		ctx.sessions.role(caller) !== "wake" ||
		caller.principal.kind !== "terminal" ||
		!rootId ||
		!sessionId ||
		!pid ||
		rootId === sessionId ||
		typeof birth !== "string" ||
		!birth ||
		birth.length > 100
	)
		throw refused();
	const verify = driverFor("antigravity")?.verifyWakeHost;
	if (!verify) throw refused();
	const parentId = ctx.registry.agentId("antigravity", rootId, null);
	const parent = ctx.registry.get(parentId);
	if (
		parent &&
		(parent.pid !== pid || parent.status === "gone" || parent.meta.acp === "1")
	)
		throw refused();
	if (parent) await ctx.subagents.refresh(parentId);
	const [host, started] = await Promise.all([
		verify(pid, rootId),
		processStart(pid),
	]);
	if (!host || started !== birth || caller.closed.aborted) throw refused();
	if (!parent)
		throw new RpcError(
			"native_wake_parent_pending",
			"Antigravity root is not yet registered.",
		);
	const id = `${parentId}${SUB_MARK}${sessionId}`;
	const child = ctx.subagents.agentFor(id);
	const root = ctx.registry.get(parentId);
	if (
		!child ||
		child.sessionId !== sessionId ||
		child.status === "gone" ||
		root?.pid !== pid ||
		root.status === "gone" ||
		root.meta.acp === "1"
	)
		throw refused();
	if (ctx.sessions.wakeFor(id))
		throw new RpcError(
			"native_wake_bound",
			"The Antigravity child already has a wake connection.",
		);
	// A refresh or an MCP connection may already have made a record for
	// this child. The relay neither claims its inbox nor enables descendants.
	const registered = ctx.registry.get(id) ?? child;
	ctx.registry.registerSubagent(registered);
	caller.principal = { kind: "agent", agentId: id };
	ctx.sessions.bind(caller);
	void ctx.subagents
		.refresh(parentId)
		.then(async () => {
			if (caller.closed.aborted || ctx.registry.closed) return;
			const target = ctx.subagents.localTarget(id);
			if (target)
				await ctx.router.flushQueued(target, ctx.deliveries.config.maxAttempts);
		})
		.catch(() => {});
	return registered;
}

export async function bindNativeChildRpc(
	ctx: AntigravityHooksCtx,
	caller: Caller,
	reg: Registration,
): Promise<Agent | null> {
	if (
		reg.harness === "antigravity" &&
		reg.meta?.nativeRootSessionId &&
		reg.meta.acp !== "1" &&
		(reg.role === "cli" || reg.role === "mcp")
	) {
		const rootId = reg.meta.nativeRootSessionId;
		const parent = ctx.registry.get(
			ctx.registry.agentId(reg.harness, rootId, null),
		);
		if (
			!parent ||
			!reg.sessionId ||
			!reg.pid ||
			parent.pid !== reg.pid ||
			(reg.role === "mcp" &&
				!ctx.sessions.ownsNativeHost(parent.id, reg.nativeHostToken)) ||
			parent.status === "gone" ||
			!(await driverFor(reg.harness)?.verifyWakeHost?.(reg.pid, rootId))
		)
			throw new RpcError(
				"forbidden",
				"Antigravity did not verify the native root process.",
			);
		await ctx.subagents.refresh(parent.id);
		const id = `${parent.id}${SUB_MARK}${reg.sessionId}`;
		const target = ctx.subagents.agentFor(id);
		if (
			!target ||
			target.sessionId !== reg.sessionId ||
			target.status === "gone" ||
			caller.closed.aborted
		)
			throw new RpcError(
				"forbidden",
				"Antigravity did not verify this child conversation.",
			);
		const previous = agentIdOf(caller.principal);
		if (previous && previous !== id)
			throw new RpcError(
				"forbidden",
				"The connection already belongs to a different conversation.",
			);
		if (
			reg.role === "mcp" &&
			ctx.sessions
				.forAgent(id)
				.some((c) => c !== caller && ctx.sessions.role(c) === "mcp")
		)
			throw new RpcError(
				"session_claimed",
				"The child already has an MCP connection.",
			);
		const child = ctx.registry.get(id) ?? target;
		child.status = target.status;
		if (reg.role === "mcp") child.registered = true;
		if (reg.capabilities?.includes("acks")) child.meta.acks = "1";
		child.meta.subagentNative = "1";
		ctx.registry.registerSubagent(child);
		caller.principal = { kind: "agent", agentId: id };
		ctx.sessions.bind(caller, reg.capabilities);
		return child;
	}
	if (
		(reg.role !== "mcp" && reg.role !== "cli") ||
		!reg.sessionId ||
		reg.meta?.acp === "1"
	)
		return null;
	const lookup =
		reg.harness === "opencode"
			? opencodeSessionIdentity
			: reg.harness === "codex"
				? codexThreadIdentity
				: null;
	if (!lookup) return null;
	const child = await lookup(reg.sessionId);
	if (!child?.parentId) {
		if (
			reg.role === "cli" ||
			reg.harness !== "codex" ||
			reg.meta?.nativeToolContext !== "1"
		)
			return null;
		if (!child || caller.closed.aborted)
			throw new RpcError(
				"not_found",
				"The invoking Codex thread could not be verified",
			);
		const git = await gitInfoAsync(child.cwd, { lane: "user" });
		if (caller.closed.aborted)
			throw new RpcError("closed", "The Codex MCP connection closed");
		return ctx.registerAgent(caller, {
			...reg,
			cwd: child.cwd,
			project: git.project,
			branch: git.branch,
		});
	}
	let parentSession = child;
	const lineage = new Set([child.id]);
	while (parentSession.parentId) {
		const id = parentSession.parentId;
		const parent =
			lineage.has(id) || lineage.size >= 10 ? null : await lookup(id);
		if (!parent)
			throw new RpcError(
				"not_found",
				"The harness did not verify a supported root for this child",
			);
		lineage.add(id);
		parentSession = parent;
	}
	if (caller.closed.aborted)
		throw new RpcError("closed", "The child MCP connection closed");
	const parentId = ctx.registry.agentId(reg.harness, parentSession.id, null);
	let parent = ctx.registry.get(parentId);
	if (!parent || parent.status === "gone")
		parent = ctx.registry.upsert({
			harness: reg.harness,
			sessionId: parentSession.id,
			pid: null,
			cwd: parentSession.cwd,
			project: null,
			branch: null,
			tags: [],
			registered: false,
			meta: parentSession.title
				? { harnessName: parentSession.title, harnessNameSource: "auto" }
				: {},
		});
	await ctx.subagents.refresh(parentId);
	const id = `${parentId}${SUB_MARK}${child.id}`;
	const discovered = ctx.subagents.agentFor(id);
	const agent =
		ctx.registry.get(id) ??
		discovered ??
		(reg.harness === "codex"
			? ({
					...parent,
					id,
					name: child.title ?? "Codex subagent",
					sessionId: child.id,
					pid: null,
					tags: [],
					activity: null,
					inbound: "accept",
					createdAt: Date.now(),
					lastSeen: Date.now(),
					meta: { subagentOf: parentId, subagentKey: child.id },
				} satisfies Agent)
			: null);
	if (
		caller.closed.aborted ||
		!agent ||
		agent.sessionId !== child.id ||
		agent.harness !== reg.harness
	)
		throw new RpcError(
			"not_found",
			"The child could not be verified in its parent's session list",
		);
	const oldId = ctx.registry.agentId(reg.harness, child.id, null);
	const currentId = agentIdOf(caller.principal);
	if (currentId && currentId !== oldId && currentId !== id)
		throw new RpcError(
			"forbidden",
			"The MCP connection already has a different session",
		);
	// A shell command borrows its verified thread identity. It can run while
	// the child's MCP connection owns the inbox, including while idle.
	if (reg.role === "cli") {
		if (!ctx.registry.get(id)) {
			agent.cwd = child.cwd;
			agent.registered = false;
			if (!discovered) agent.meta.subagentOutboundOnly = "1";
			ctx.registry.registerSubagent(agent);
		}
		caller.principal = { kind: "agent", agentId: id };
		ctx.sessions.bind(caller);
		return agent;
	}

	if (
		[id, oldId].some((key) =>
			ctx.sessions
				.forAgent(key)
				.some((c) => c !== caller && ctx.sessions.role(c) === "mcp"),
		)
	)
		throw new RpcError(
			"session_claimed",
			"The child already has an MCP connection",
		);
	agent.cwd = child.cwd;
	agent.status = "busy";
	agent.registered = true;
	agent.meta.subagentNative = "1";
	if (!discovered) agent.meta.subagentOutboundOnly = "1";
	else delete agent.meta.subagentOutboundOnly;
	if (reg.capabilities?.includes("acks")) agent.meta.acks = "1";
	ctx.store.reassign(oldId, id);
	ctx.waiters.reassign(oldId, id);
	ctx.registry.delete(oldId);
	ctx.registry.registerSubagent(agent);
	caller.principal = { kind: "agent", agentId: id };
	ctx.sessions.bind(caller);
	agent.reach = ctx.registry.reachOf(agent);
	ctx.events.emit("agent", { action: "join", agent: toPublic(agent) });
	void ctx.deliveries.back(agent).catch(() => {});
	void ctx.subagents.refresh(parentId);
	return agent;
}

export async function handleAntigravityHookRpc(
	ctx: AntigravityHooksCtx,
	method: string,
	caller: Caller,
	p: Record<string, unknown>,
): Promise<unknown> {
	const { registry } = ctx;
	switch (method) {
		case "claude.subagent.bind":
			return {
				agent: ctx.publicAgent(
					await ctx.claudeChildHooks.bind(caller, p.proof, p.tool),
				),
			};
		case "native.hook.continue":
		case "native.hook.collect": {
			const me = registry.self(caller);
			const root = me.meta.subagentOf ? registry.get(me.meta.subagentOf) : me;
			if (
				ctx.sessions.role(caller) !== "cli" ||
				!root?.pid ||
				!root.sessionId ||
				root.status === "gone" ||
				!me.sessionId ||
				root.pid !== p.pid ||
				me.sessionId !== p.sessionId ||
				me.status === "gone" ||
				me.meta.acp === "1" ||
				me.harness !== "antigravity"
			)
				throw new RpcError(
					"forbidden",
					"Hook does not match a native conversation.",
				);
			if (p.phase === "pre-tool" && !ctx.interrupts.hooks.has(me.id))
				return { messages: [] };
			if (
				root === me &&
				registry.hasNativeHook(me) &&
				!ctx.interrupts.hooks.has(me.id) &&
				!registry.needsNativeTurnStatus(me, p.status) &&
				ctx.router.canSkipNativeHook(me.id, p.invocation === 0)
			)
				return { messages: [] };
			const host = await driverFor(me.harness)?.verifyWakeHost?.(
				root.pid,
				root.sessionId,
			);
			if (!host || caller.closed.aborted)
				throw new RpcError(
					"forbidden",
					"Native conversation is no longer active.",
				);
			const stop = method === "native.hook.continue";
			if (
				stop &&
				(typeof p.stopExecution !== "number" ||
					!Number.isSafeInteger(p.stopExecution) ||
					p.stopExecution < 0)
			)
				return { messages: [] };
			const pre =
				typeof p.invocation === "number" &&
				Number.isSafeInteger(p.invocation) &&
				p.invocation >= 0;
			const birth =
				(root === me && typeof p.hookRevision === "string") ||
				stop ||
				(p.phase === "end" && p.interrupted === true) ||
				pre ||
				ctx.interrupts.hooks.has(me.id)
					? await processStart(root.pid, "user")
					: null;
			if (root === me && birth && typeof p.hookRevision === "string")
				await registry.refreshNativeHooks();
			if (caller.closed.aborted || ctx.isStopped) return { messages: [] };
			const firstObservation = !registry.hasNativeHook(me);
			if (root === me) registry.noteNativeHook(me, birth, p.hookRevision);
			if (firstObservation) await ctx.subagents.refresh(root.id);
			const current =
				root === me ? registry.get(me.id) : ctx.subagents.localTarget(me.id);
			const liveRoot = registry.get(root.id);
			if (
				!current ||
				!liveRoot ||
				liveRoot.status === "gone" ||
				liveRoot.pid !== p.pid ||
				liveRoot.sessionId !== root.sessionId ||
				(birth &&
					liveRoot.meta.processStart &&
					birth !== liveRoot.meta.processStart) ||
				current.sessionId !== p.sessionId ||
				current.status === "gone" ||
				current.meta.acp === "1"
			)
				return { messages: [] };
			if (p.phase === "pre-tool") {
				return {
					messages: [],
					denyTool: ctx.interrupts.hooks.shouldDenyTool(
						current,
						Number(p.pid),
						birth,
					),
				};
			}
			if (
				ctx.interrupts.hooks.consume(
					current,
					Number(p.pid),
					birth,
					p.phase,
					p.initialNumSteps,
					p.invocationNum,
				)
			)
				return { messages: [], terminate: true };
			if (stop || p.phase === "end") {
				if (!stop && birth && p.status === "idle" && p.interrupted === true)
					ctx.router.retainNativeNextTurn(current);
				const continueTurn =
					stop &&
					!!birth &&
					ctx.router.planNativeContinuation(
						current,
						birth,
						Number(p.stopExecution),
					);
				if (!continueTurn && p.status === "idle") {
					registry.noteNativeTurnStatus(current, "idle");
					if (registry.wakeRelay(current))
						void ctx.router.releaseNextTurn(current);
				}
				return stop ? { messages: [], continueTurn } : { messages: [] };
			}
			if (pre && p.status === "busy")
				registry.noteNativeTurnStatus(current, "busy");
			return {
				messages: ctx.router.takeForHook(
					caller,
					current,
					p.first === true,
					pre && birth
						? { birth, invocation: Number(p.invocation) }
						: undefined,
				),
			};
		}
		case "claude.turn.observe": {
			const id = agentIdOf(caller.principal);
			const agent = id ? ctx.registry.get(id) : undefined;
			const before = agent && ctx.registry.claudeTurnStops.can(agent);
			const stop = await ctx.registry.claudeTurnStops.observe(agent, p);
			if (agent && before !== ctx.registry.claudeTurnStops.can(agent))
				ctx.events.emit("agent", {
					action: "update",
					agent: toPublic(agent),
				});
			return { stop };
		}
		case "claude.subagent.collect":
			return await ctx.claudeChildHooks.collect(caller, p);
		case "claude.subagent.confirm":
			return ctx.claudeChildHooks.confirm(caller);
		default:
			throw new RpcError("unknown_method", `unknown method ${method}`);
	}
}
