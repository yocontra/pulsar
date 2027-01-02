import { ACTING_OPS, type ActingOp } from "../http/wire/acting.ts";
import type { SharingRole } from "../http/wire/collab.ts";
import { fail } from "../rpc.ts";
import type { Principal } from "./caller.ts";

export type { SharingRole };

function isSharedViewerOp(op: string): boolean {
	return (
		op === "tree" ||
		op === "agents" ||
		op === "facets" ||
		op === "search" ||
		op === "attention" ||
		op === "recent" ||
		op === "receipts" ||
		op === "subscribe" ||
		op === "transcript.read" ||
		op === "agents.inspect" ||
		op === "changes" ||
		op === "files" ||
		op === "terminal.read" ||
		op === "queue.list" ||
		op === "modes" ||
		op === "commands" ||
		op === "approvals.read" ||
		op === "approvals.list" ||
		op === "presence.read" ||
		op === "chat.read" ||
		op === "sharing.read" ||
		op === "elevation.read" ||
		op === "git.why"
	);
}

function isSharedParticipantOp(op: string): boolean {
	return (
		op === "send" ||
		op === "reply" ||
		op === "chat" ||
		op === "chat.post" ||
		op === "doc.comment"
	);
}

//@ verify
//@ ensures isSharedViewerOp(op) ==> \result
//@ ensures role === "editor" ==> \result
//@ ensures role === "viewer" ==> (\result <==> isSharedViewerOp(op))
//@ ensures role === "viewer" && (op === "send" || op === "reply" || op === "chat.post" || op === "doc.comment") ==> !\result
//@ ensures role !== "editor" && (op === "terminal.open" || op === "queue.withdraw" || op === "queue.promote" || op === "files.write" || op === "hitl.respond" || op === "stop") ==> !\result
export function sharedRoleAllows(role: SharingRole, op: string): boolean {
	if (role === "editor") return true;
	if (role === "participant")
		return isSharedViewerOp(op) || isSharedParticipantOp(op);
	if (role === "viewer") return isSharedViewerOp(op);
	return false;
}

export function authorizeSharedRole(role: SharingRole, op: string): void {
	if (!sharedRoleAllows(role, op)) {
		fail(
			"forbidden",
			`shared session role "${role}" is not permitted to perform ${op}`,
		);
	}
}

const SOCKET_AGENT_OPS = [
	"whoami",
	"set_identity",
	"set_status",
	"ack",
	"nack",
	"msg.ack",
	"msg.done",
	"msg.nack",
	"resume_key",
	"harness_name",
	"interrupt_result",
	"wake_result",
	"control_result",
	"approval.request",
	"claude.subagent.bind",
	"acp.tool.bind",
	"kimi.send.confirm",
	"native.hook.collect",
	"native.hook.continue",
	"claude.turn.observe",
	"claude.subagent.collect",
	"claude.subagent.confirm",
	"interaction.ask",
	"interaction.local",
	"acp.children",
	"pi.child",
	"acp.history",
	"acp.notice",
	"acp.usage.turn",
	"acp.pi.steer",
	"acp.steer",
] as const;

const SOCKET_USER_OPS = [
	"hello",
	"status",
	"list",
	"send",
	"transcript.read",
	"agents.inspect",
	"stop",
	"lookup",
	"passkeys.list",
	"passkeys.remove",
	"sensitive.open",
	"manage_agent",
	"scripts.list",
	"profiles.list",
	"profiles.save",
	"profiles.delete",
	"settings.control_policy",
	"checkpoints.list",
	"git.why",
	"fleet.status",
	"terminal.io",
	"agent.attach_info",
	"rooms.list",
	"rooms.get",
	"rooms.create",
	"rooms.post",
	"rooms.join",
	"rooms.leave",
	"rooms.pin",
	"rooms.archive",
	"rooms.committee",
	"rooms.advisor",
	"forges.issues",
	"git.suggest",
	"settings.integrations.read",
	"lanes.list",
	"lanes.get",
	"schedules.list",
	"schedules.get",
	"schedules.runs",
	"watchers.list",
	"watchers.get",
	"watchers.runs",
	"workflows.list",
	"workflows.runs",
	"hitl.list",
	"hitl.get",
	"guardrails.list",
] as const;

const SOCKET_LOCAL_OPS = [
	"reply",
	"inbox",
	"wait",
	"history",
	"tail",
	"shutdown",
	"pool.list",
	"pool.change",
	"presence.word",
	"scripts.exec",
	"agent.yolo",
	"lanes.create",
	"lanes.add_tasks",
	"lanes.claim",
	"lanes.heartbeat",
	"lanes.release",
	"lanes.block",
	"lanes.unblock",
	"lanes.reopen",
	"lanes.complete",
	"lanes.fail",
	"lanes.requeue",
	"lanes.cancel",
	"watchers.create",
	"watchers.update",
	"watchers.pause",
	"watchers.resume",
	"watchers.delete",
	"schedules.create",
	"schedules.update",
	"schedules.pause",
	"schedules.resume",
	"schedules.trigger",
	"schedules.delete",
	"workflows.save",
	"workflows.run",
	"guardrails.add",
	"guardrails.remove",
	"remote_mcp.list",
	"remote_mcp.create",
	"remote_mcp.pair",
	"remote_mcp.revoke",
	"plugins.list",
	"plugins.enable",
	"plugins.disable",
	"plugins.ui",
	"plugins.reload",
] as const;

export const OPS = [
	...SOCKET_AGENT_OPS,
	...SOCKET_USER_OPS,
	...SOCKET_LOCAL_OPS,
] as const;

const HTTP_USER_OPS = [
	"tree",
	"agents",
	"facets",
	"search",
	"attention",
	"recent",
	"receipts",
	"subscribe",
	"approve",
	"passkeys.register",
	"push.subscribe",
	"acting.options",
	"hosted",
	"usage",
	"diagnostics",
] as const;

export const HTTP_OPS = [...HTTP_USER_OPS, ...ACTING_OPS] as const;

export const FED_OPS = [
	"fed.hello",
	"fed.digest",
	"fed.subscribe",
	"fed.deliver",
	"fed.receipts",
	"fed.act",
] as const;

export type SocketOp = (typeof OPS)[number];
export type HttpOp = (typeof HTTP_OPS)[number];
export type FedOp = (typeof FED_OPS)[number];
export type Op = SocketOp | HttpOp | FedOp;

export const ALL_OPS: readonly Op[] = [...OPS, ...HTTP_OPS, ...FED_OPS];

const OPS_SET: ReadonlySet<string> = new Set<string>(OPS);
const FED: ReadonlySet<Op> = new Set<Op>(FED_OPS);
const AGENT_ONLY: ReadonlySet<Op> = new Set<Op>(SOCKET_AGENT_OPS);
const PASSKEY_OPS: ReadonlySet<Op> = new Set<Op>([
	"push.subscribe",
	"passkeys.register",
]);
const ACTING_SET: ReadonlySet<Op> = new Set<Op>(ACTING_OPS);
const USER_OPS: ReadonlySet<Op> = new Set<Op>([
	...SOCKET_USER_OPS,
	...HTTP_USER_OPS,
	...ACTING_OPS,
]);
const SESSION_OPS: ReadonlySet<Op> = new Set<Op>([
	"stop",
	"passkeys.remove",
	...ACTING_OPS,
]);

export function isActingOp(op: unknown): op is ActingOp {
	return typeof op === "string" && ACTING_SET.has(op as Op);
}

export function isOp(method: string): method is SocketOp {
	return OPS_SET.has(method);
}

export function authorize(principal: Principal, op: Op, target?: string) {
	if (FED.has(op) !== (principal.kind === "peer"))
		fail(
			"forbidden",
			principal.kind === "peer"
				? `a linked node may not call ${op}`
				: `${op} is for linked Pulsar nodes only`,
		);
	if (
		(ACTING_SET.has(op) || op === "acting.options") &&
		principal.kind !== "human"
	)
		fail(
			"forbidden",
			`only the human operator may call ${op}, from the app after Prove Human`,
		);
	if (op === "sensitive.open" && principal.kind !== "terminal")
		fail("forbidden", "Use an operator terminal");
	if (op.startsWith("remote_mcp.") && principal.kind !== "terminal")
		fail("forbidden", "Use an operator terminal");
	if (
		(op === "plugins.enable" ||
			op === "plugins.disable" ||
			op === "plugins.ui" ||
			op === "plugins.reload") &&
		principal.kind !== "terminal"
	)
		fail("forbidden", "Use an operator terminal");
	if (op === "plugins.list" && principal.kind === "agent")
		fail("forbidden", "agents cannot list daemon plugins");
	if (op === "hosted" && principal.kind !== "human")
		fail("forbidden", "only the pool operator can read hosted tasks");
	if (op === "approve" && principal.kind !== "human")
		fail(
			"forbidden",
			principal.kind === "agent"
				? "agents can never approve"
				: "only the human operator approves, from the app after Prove Human (Face ID / Touch ID)",
		);
	switch (principal.kind) {
		case "agent":
			if (op === "stop" && target !== principal.agentId)
				fail("forbidden", "an agent may not stop other agents");
			if (op === "transcript.read" && target !== principal.agentId)
				fail("forbidden", "an agent may read only its own transcript");
			if (op === "presence.word")
				fail("forbidden", "the word is typed at a terminal");
			if (op === "scripts.exec")
				fail(
					"forbidden",
					"agents cannot run arbitrary scripts directly over RPC",
				);
			if (op === "agent.yolo")
				fail("forbidden", "agents cannot toggle YOLO auto-approve");
			if (PASSKEY_OPS.has(op))
				fail(
					"forbidden",
					"agents can't register passkeys or subscribe to notifications",
				);
			if (op === "shutdown")
				fail(
					"forbidden",
					"an agent can't stop the daemon; run `pulsar stop` in a terminal",
				);
			return;
		case "terminal":
			if (AGENT_ONLY.has(op))
				fail("not_registered", "this connection has not said hello");
			if (op === "passkeys.register")
				fail(
					"forbidden",
					"proving you're human happens in the app, with Face ID / Touch ID",
				);
			return;
		case "human":
			if (!USER_OPS.has(op))
				fail("forbidden", `the human operator may not call ${op} here`);
			if (SESSION_OPS.has(op) && !principal.verified)
				fail(
					"session_required",
					"prove you're human first (Prove Human, Face ID / Touch ID)",
				);
			return;
		case "peer":
			return;
	}
}

export function authorizeForwarded(
	peer: Principal,
	user: Principal,
	op: Op,
	target?: string,
) {
	if (peer.kind !== "peer")
		fail("forbidden", "only a linked peer forwards actions");
	if (user.kind !== "human")
		fail("forbidden", "a peer forwards only its user's actions");
	authorize(user, op, target);
}

export function authorizePluginRpc(
	principal: Principal,
	access: "terminal" | "operator" | "agent" | "any",
) {
	if (principal.kind === "peer") {
		fail("forbidden", "a linked node may not call plugin RPC methods");
	}
	if (access === "any") return;
	if (access === "terminal") {
		if (principal.kind !== "terminal")
			fail("forbidden", "Use an operator terminal");
		return;
	}
	if (access === "operator") {
		if (principal.kind === "terminal") return;
		if (principal.kind === "human" && principal.verified === true) return;
		fail("forbidden", "Only the operator may call this plugin method");
	}
	// access === "agent"
	if (principal.kind === "agent" || principal.kind === "terminal") return;
	if (principal.kind === "human" && principal.verified === true) return;
	fail("forbidden", "Not authorized for this plugin method");
}
