import { gitInfoAsync } from "../../git.ts";
import { codexThreadIdentity } from "../../harnesses/codex-child-ident.ts";
import { driverFor } from "../../harnesses/index.ts";
import { opencodeSessionIdentity } from "../../harnesses/opencode-ident.ts";
import { processStart } from "../../processes.ts";
import { fail } from "../../rpc.ts";
import type { Agent, Registration } from "../../types.ts";
import { agentIdOf, type Caller } from "../caller.ts";
import type { PulsarService } from "../index.ts";
import { SUB_MARK } from "../pool.ts";
import { toPublic } from "../util.ts";

export async function bindAntigravityChildWakeRpc(
	service: PulsarService,
	caller: Caller,
	reg: Registration,
): Promise<Agent> {
	const { registry, sessions, subagents } = service;
	const rootId = reg.meta?.nativeRootSessionId;
	const birth = reg.meta?.nativeWakeBirth;
	const sessionId = reg.sessionId;
	const pid = reg.pid;
	function refused(): never {
		fail("forbidden", "Antigravity did not verify this child wake process.");
	}
	if (
		reg.harness !== "antigravity" ||
		reg.role !== "wake" ||
		!caller.nativeWakeOnly ||
		sessions.role(caller) !== "wake" ||
		caller.principal.kind !== "terminal" ||
		!rootId ||
		!sessionId ||
		!pid ||
		rootId === sessionId ||
		typeof birth !== "string" ||
		!birth ||
		birth.length > 100
	)
		refused();
	const verify = driverFor("antigravity")?.verifyWakeHost;
	if (!verify) refused();
	const parentId = registry.agentId("antigravity", rootId, null);
	const parent = registry.get(parentId);
	if (
		parent &&
		(parent.pid !== pid || parent.status === "gone" || parent.meta.acp === "1")
	)
		refused();
	if (parent) await subagents.refresh(parentId);
	const [host, started] = await Promise.all([
		verify(pid, rootId),
		processStart(pid),
	]);
	if (!host || started !== birth || caller.closed.aborted) refused();
	if (!parent)
		fail(
			"native_wake_parent_pending",
			"Antigravity root is not yet registered.",
		);
	const id = `${parentId}${SUB_MARK}${sessionId}`;
	const child = subagents.agentFor(id);
	const root = registry.get(parentId);
	if (
		!child ||
		child.sessionId !== sessionId ||
		child.status === "gone" ||
		root?.pid !== pid ||
		root.status === "gone" ||
		root.meta.acp === "1"
	)
		refused();
	if (sessions.wakeFor(id))
		fail(
			"native_wake_bound",
			"The Antigravity child already has a wake connection.",
		);
	const registered = registry.get(id) ?? child;
	registry.registerSubagent(registered);
	caller.principal = { kind: "agent", agentId: id };
	sessions.bind(caller);
	void subagents
		.refresh(parentId)
		.then(async () => {
			if (caller.closed.aborted || registry.closed) return;
			const target = subagents.localTarget(id);
			if (target)
				await service.router.flushQueued(
					target,
					service.deliveries.config.maxAttempts,
				);
		})
		.catch(() => {});
	return registered;
}

const VERIFIED_MS = 1_000;
const verified = new WeakMap<
	Caller,
	{ pid: number; rootId: string; at: number }
>();

/**
 * The hook of a child conversation needs this proof for its hello and again to
 * collect its messages, a moment later. The proof starts processes, so the
 * second step uses that of the first. Another connection never does.
 */
async function verifyHookHost(caller: Caller, pid: number, rootId: string) {
	const last = verified.get(caller);
	const age = last ? performance.now() - last.at : VERIFIED_MS;
	if (last?.pid === pid && last.rootId === rootId && age < VERIFIED_MS)
		return true;
	verified.delete(caller);
	const at = performance.now();
	if (!(await driverFor("antigravity")?.verifyWakeHost?.(pid, rootId)))
		return false;
	verified.set(caller, { pid, rootId, at });
	return true;
}

export async function bindNativeChildRpc(
	service: PulsarService,
	caller: Caller,
	reg: Registration,
): Promise<Agent | null> {
	const { registry, sessions, subagents } = service;
	if (
		reg.harness === "antigravity" &&
		reg.meta?.nativeRootSessionId &&
		reg.meta.acp !== "1" &&
		(reg.role === "cli" || reg.role === "mcp")
	) {
		const rootId = reg.meta.nativeRootSessionId;
		const parent = registry.get(registry.agentId(reg.harness, rootId, null));
		if (
			!parent ||
			!reg.sessionId ||
			!reg.pid ||
			parent.pid !== reg.pid ||
			(reg.role === "mcp" &&
				!sessions.ownsNativeHost(parent.id, reg.nativeHostToken)) ||
			parent.status === "gone" ||
			!(await verifyHookHost(caller, reg.pid, rootId))
		)
			fail("forbidden", "Antigravity did not verify the native root process.");
		await subagents.refresh(parent.id);
		const id = `${parent.id}${SUB_MARK}${reg.sessionId}`;
		const target = subagents.agentFor(id);
		if (
			!target ||
			target.sessionId !== reg.sessionId ||
			target.status === "gone" ||
			caller.closed.aborted
		)
			fail("forbidden", "Antigravity did not verify this child conversation.");
		const previous = agentIdOf(caller.principal);
		if (previous && previous !== id)
			fail(
				"forbidden",
				"The connection already belongs to a different conversation.",
			);
		if (
			reg.role === "mcp" &&
			sessions
				.forAgent(id)
				.some((c) => c !== caller && sessions.role(c) === "mcp")
		)
			fail("session_claimed", "The child already has an MCP connection.");
		const child = registry.get(id) ?? target;
		child.status = target.status;
		if (reg.role === "mcp") child.registered = true;
		if (reg.capabilities?.includes("acks")) child.meta.acks = "1";
		child.meta.subagentNative = "1";
		registry.registerSubagent(child);
		caller.principal = { kind: "agent", agentId: id };
		sessions.bind(caller, reg.capabilities);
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
			fail("not_found", "The invoking Codex thread could not be verified");
		const git = await gitInfoAsync(child.cwd, { lane: "user" });
		if (caller.closed.aborted)
			fail("closed", "The Codex MCP connection closed");
		return service.registerAgent(caller, {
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
			fail(
				"not_found",
				"The harness did not verify a supported root for this child",
			);
		lineage.add(id);
		parentSession = parent;
	}
	if (caller.closed.aborted) fail("closed", "The child MCP connection closed");
	const parentId = registry.agentId(reg.harness, parentSession.id, null);
	let parent = registry.get(parentId);
	if (!parent || parent.status === "gone")
		parent = registry.upsert({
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
	await subagents.refresh(parentId);
	const id = `${parentId}${SUB_MARK}${child.id}`;
	const discovered = subagents.agentFor(id);
	const agent =
		registry.get(id) ??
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
		fail(
			"not_found",
			"The child could not be verified in its parent's session list",
		);
	const oldId = registry.agentId(reg.harness, child.id, null);
	const currentId = agentIdOf(caller.principal);
	if (currentId && currentId !== oldId && currentId !== id)
		fail("forbidden", "The MCP connection already has a different session");
	if (reg.role === "cli") {
		if (!registry.get(id)) {
			agent.cwd = child.cwd;
			agent.registered = false;
			if (!discovered) agent.meta.subagentOutboundOnly = "1";
			registry.registerSubagent(agent);
		}
		caller.principal = { kind: "agent", agentId: id };
		sessions.bind(caller);
		return agent;
	}
	if (
		[id, oldId].some((key) =>
			sessions
				.forAgent(key)
				.some((c) => c !== caller && sessions.role(c) === "mcp"),
		)
	)
		fail("session_claimed", "The child already has an MCP connection");
	agent.cwd = child.cwd;
	agent.status = "busy";
	agent.registered = true;
	agent.meta.subagentNative = "1";
	if (!discovered) agent.meta.subagentOutboundOnly = "1";
	else delete agent.meta.subagentOutboundOnly;
	if (reg.capabilities?.includes("acks")) agent.meta.acks = "1";
	service.store.reassign(oldId, id);
	service.waiters.reassign(oldId, id);
	registry.delete(oldId);
	registry.registerSubagent(agent);
	caller.principal = { kind: "agent", agentId: id };
	sessions.bind(caller);
	agent.reach = registry.reachOf(agent);
	service.events.emit("agent", { action: "join", agent: toPublic(agent) });
	void service.deliveries.back(agent).catch(() => {});
	void subagents.refresh(parentId);
	return agent;
}

export async function handleAntigravityHookRpc(
	service: PulsarService,
	method: string,
	caller: Caller,
	p: Record<string, unknown>,
): Promise<unknown> {
	const { registry, sessions, subagents, interrupts, claudeChildHooks } =
		service;
	switch (method) {
		case "claude.subagent.bind":
			return {
				agent: service.publicAgent(
					await claudeChildHooks.bind(caller, p.proof, p.tool),
				),
			};
		case "native.hook.continue":
		case "native.hook.collect": {
			const me = registry.self(caller);
			const root = me.meta.subagentOf ? registry.get(me.meta.subagentOf) : me;
			if (
				sessions.role(caller) !== "cli" ||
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
				fail("forbidden", "Hook does not match a native conversation.");
			if (p.phase === "pre-tool" && !interrupts.hooks.has(me.id))
				return { messages: [] };
			if (
				root === me &&
				registry.hasNativeHook(me) &&
				!interrupts.hooks.has(me.id) &&
				!registry.needsNativeTurnStatus(me, p.status) &&
				service.router.canSkipNativeHook(me.id, p.invocation === 0)
			)
				return { messages: [] };
			const host = await verifyHookHost(caller, root.pid, root.sessionId);
			if (!host || caller.closed.aborted)
				fail("forbidden", "Native conversation is no longer active.");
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
				interrupts.hooks.has(me.id)
					? await processStart(root.pid, "user")
					: null;
			if (root === me && birth && typeof p.hookRevision === "string")
				await registry.refreshNativeHooks();
			if (caller.closed.aborted || service.isStopped) return { messages: [] };
			const firstObservation = !registry.hasNativeHook(me);
			if (root === me) registry.noteNativeHook(me, birth, p.hookRevision);
			if (firstObservation) await subagents.refresh(root.id);
			const current =
				root === me ? registry.get(me.id) : subagents.localTarget(me.id);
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
					denyTool: interrupts.hooks.shouldDenyTool(
						current,
						Number(p.pid),
						birth,
					),
				};
			}
			if (
				interrupts.hooks.consume(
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
					service.router.retainNativeNextTurn(current);
				const continueTurn =
					stop &&
					!!birth &&
					service.router.planNativeContinuation(
						current,
						birth,
						Number(p.stopExecution),
					);
				if (!continueTurn && p.status === "idle") {
					registry.noteNativeTurnStatus(current, "idle");
					if (registry.wakeRelay(current))
						void service.router.releaseNextTurn(current);
				}
				if (!stop && p.betweenTurns === true) {
					registry.noteBetweenTurns(current, true);
					if (registry.wakeRelay(current))
						void service.router.releaseNextTurn(current);
				}
				return stop ? { messages: [], continueTurn } : { messages: [] };
			}
			if (pre && p.status === "busy") registry.noteBetweenTurns(current, false);
			if (pre && p.status === "busy")
				registry.noteNativeTurnStatus(current, "busy");
			return {
				messages: service.router.takeForHook(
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
			const agent = id ? registry.get(id) : undefined;
			const before = agent && registry.claudeTurnStops.can(agent);
			const stop = await registry.claudeTurnStops.observe(agent, p);
			if (agent && before !== registry.claudeTurnStops.can(agent))
				service.events.emit("agent", {
					action: "update",
					agent: toPublic(agent),
				});
			return { stop };
		}
		case "claude.subagent.collect":
			return await claudeChildHooks.collect(caller, p);
		case "claude.subagent.confirm":
			return claudeChildHooks.confirm(caller);
		default:
			fail("unknown_method", `unknown method ${method}`);
	}
}
