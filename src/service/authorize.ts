import { fail } from "../rpc.ts";
import type { Principal } from "./caller.ts";

/** Agent-only socket RPC ops (act on the caller's own agent). */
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
	"acp.notice",
	"acp.usage.turn",
	"acp.pi.steer",
	"acp.steer",
] as const;

/** Socket RPC ops available to both human operators and local agents/terminals. */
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
	/** Multi-agent bus rooms, Swarm Boards, committees, and read-only advisors. */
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
	"workflows.list",
	"workflows.runs",
	"hitl.list",
	"hitl.get",
	"guardrails.list",
] as const;

/** Socket RPC ops for local agents/terminals only (not the human HTTP app). */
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
	"lanes.complete",
	"lanes.fail",
	"lanes.requeue",
	"lanes.cancel",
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
] as const;

/** Every operation the socket RPC serves (its method names). */
export const OPS = [
	...SOCKET_AGENT_OPS,
	...SOCKET_USER_OPS,
	...SOCKET_LOCAL_OPS,
] as const;

/** Acting ops: passkey-gated operator mutations on an agent's machine. */
export const ACTING_OPS = [
	"attachments.upload",
	"files.write",
	"agents.launch",
	"hosted.write",
	"git.commit",
	"git.push",
	"git.pr",
	"git.comment",
	"git.reply",
	"git.resolve",
	"git.review",
	"git.merge",
	"queue.withdraw",
	"queue.promote",
	"settings.integrations",
	/** Switch an agent's mode or toggle runtime YOLO auto-approve (src/service/controls.ts). */
	"agents.mode",
	"agents.yolo",
	"agents.plan",
	"agents.command",
	"scripts.run",
	"agents.fork",
	"agents.archive",
	"checkpoints.create",
	"checkpoints.restore",
	"terminal.open",
	"lanes.manage",
	"schedules.manage",
	"workflows.manage",
	"hitl.respond",
	"secrets.release",
	"settings.guardrails",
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

/** Operations only the HTTP transport serves (the app's pool views). */
export const HTTP_OPS = [...HTTP_USER_OPS, ...ACTING_OPS] as const;

/** Operations only the federation transport (`/fed/v1`) serves. */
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
export type ActingOp = (typeof ACTING_OPS)[number];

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
