import { canonicalJson, sha256hex } from "../canonical.ts";
import type { ActingOp } from "../http/wire/acting.ts";
import { fail } from "../rpc.ts";
import type { Store } from "../store.ts";
import { authorize, isActingOp } from "./authorize.ts";
import { type Principal, principalLabel } from "./caller.ts";
import type { Passkeys, RelyingParty } from "./passkeys.ts";
import { isLocalSubagentId, splitAddress, splitSubagentId } from "./pool.ts";
import type { Registry } from "./registry.ts";

export const ACTING_SCOPE: Record<ActingOp, "agent" | "machine"> = {
	"attachments.upload": "agent",
	"files.write": "agent",
	"agents.launch": "machine",
	"hosted.write": "machine",
	"git.commit": "agent",
	"git.push": "agent",
	"git.pr": "agent",
	"git.comment": "agent",
	"git.reply": "agent",
	"git.resolve": "agent",
	"git.review": "agent",
	"git.merge": "agent",
	"queue.withdraw": "agent",
	"queue.promote": "agent",
	"settings.integrations": "machine",
	"agents.mode": "agent",
	"agents.yolo": "agent",
	"agents.plan": "agent",
	"agents.command": "agent",
	"scripts.run": "agent",
	"agents.fork": "agent",
	"agents.archive": "agent",
	"checkpoints.create": "agent",
	"checkpoints.restore": "agent",
	"terminal.open": "agent",
	"lanes.manage": "machine",
	"schedules.manage": "machine",
	"workflows.manage": "machine",
	"hitl.respond": "machine",
	"secrets.release": "machine",
	"settings.guardrails": "machine",
};

export type VerifiedUser = Extract<Principal, { kind: "human" }> & {
	verified: true;
};

export type ActingHandler = (ctx: {
	user: VerifiedUser;
	agent: string | null;
	params: unknown;
}) => Promise<unknown>;

export interface ActTarget {
	agent?: string | null;
	machine?: string | null;
}

export interface RelayedAct {
	op: ActingOp;
	agent: string | null;
	params: unknown;
}

export interface ActingRelay {
	actingOptions(
		machineId: string,
		act: RelayedAct,
		as: Principal,
	): Promise<unknown>;
	acting(
		machineId: string,
		act: RelayedAct & { assertion: unknown },
		as: Principal,
	): Promise<unknown>;
	machineIdOf(machine: string): string | null;
}

export function actDigest(params: unknown): string {
	return sha256hex(canonicalJson(params ?? null));
}

const bindTarget = (agent: string | null) => agent ?? "machine:";

interface ActingOptions {
	registry: Registry;
	store: Store;
	passkeys: Passkeys;
	machineId: () => string;
	machine: () => string;
	relay: () => ActingRelay | null;
	attachmentChild?: (id: string) => Promise<boolean>;
	commandChild?: (id: string) => Promise<boolean>;
}

type Resolved =
	| { remote: false; agent: string | null }
	| { remote: true; machineId: string; agent: string | null };

export class Acting {
	private handlers = new Map<ActingOp, ActingHandler>();
	private o: ActingOptions;
	onActed: (agentId: string | null) => void = () => {};

	constructor(o: ActingOptions) {
		this.o = o;
	}

	register(op: ActingOp, handler: ActingHandler): () => void {
		if (this.handlers.has(op))
			throw new Error(`acting op ${op} already has a handler`);
		this.handlers.set(op, handler);
		return () => {
			if (this.handlers.get(op) === handler) this.handlers.delete(op);
		};
	}

	unregister(op: ActingOp) {
		this.handlers.delete(op);
	}

	async run(
		principal: Principal,
		op: ActingOp,
		target: ActTarget,
		params: unknown,
		assertion?: unknown,
	): Promise<unknown> {
		const result = await this.runOnce(principal, op, target, params, assertion);
		const launched = (result as { agentId?: unknown } | null)?.agentId;
		this.onActed(
			target.agent ?? (typeof launched === "string" ? launched : null),
		);
		return result;
	}

	private async runOnce(
		principal: Principal,
		op: ActingOp,
		target: ActTarget,
		params: unknown,
		assertion?: unknown,
	): Promise<unknown> {
		const where = await this.resolve(principal, op, target);
		if (!where.remote) return this.runHere(principal, op, where.agent, params);
		if (assertion === undefined)
			fail(
				"session_required",
				"this action on another machine needs Face ID / Touch ID for that action",
			);
		return this.relay().acting(
			where.machineId,
			{ op, agent: where.agent, params, assertion },
			principal,
		);
	}

	async runShared(
		principal: Principal,
		op: ActingOp,
		id: string,
		params: unknown,
		check: () => void,
	) {
		if (ACTING_SCOPE[op] !== "agent")
			fail("forbidden", "This action requires machine access");
		const where = await this.resolve(principal, op, { agent: id });
		if (where.remote || where.agent !== id)
			fail("forbidden", "Shared actions require the local session");
		check();
		return this.runHere(principal, op, id, params);
	}

	async options(
		principal: Principal,
		op: ActingOp,
		target: ActTarget,
		params: unknown,
	): Promise<unknown> {
		authorize(principal, "acting.options");
		const where = await this.resolve(principal, op, target);
		if (!where.remote)
			fail(
				"bad_request",
				"an action on this machine uses your passkey session; no options needed",
			);
		return this.relay().actingOptions(
			where.machineId,
			{ op, agent: where.agent, params },
			principal,
		);
	}

	async optionsFor(
		user: Principal,
		rp: RelyingParty,
		act: RelayedAct,
		requester: string,
	): Promise<unknown> {
		const login = await this.homeCheck(user, act);
		return this.o.passkeys.actOptions(
			login,
			rp,
			{
				op: act.op,
				target: bindTarget(act.agent),
				digest: actDigest(act.params),
			},
			requester,
		);
	}

	async runFor(
		user: Principal,
		rp: RelyingParty,
		act: RelayedAct & { assertion: unknown },
		via: string,
	): Promise<unknown> {
		const login = await this.homeCheck(user, act);
		const signer = await this.o.passkeys.verifyAct(
			login,
			rp,
			{
				op: act.op,
				target: bindTarget(act.agent),
				digest: actDigest(act.params),
			},
			act.assertion,
		);
		const verified = { ...(user as VerifiedUser), verified: true as const };
		this.o.store.audit({
			at: Date.now(),
			principal: principalLabel(verified),
			op: `${act.op}.relayed`,
			target: bindTarget(act.agent),
			detail: JSON.stringify({ device: signer.device, via }),
			ok: true,
		});
		return this.runHere(verified, act.op, act.agent, act.params);
	}

	private async runHere(
		principal: Principal,
		op: ActingOp,
		agent: string | null,
		params: unknown,
	): Promise<unknown> {
		authorize(principal, op, agent ?? undefined);
		const handler = this.handlers.get(op);
		const audit = (ok: boolean, detail: string | null) =>
			this.o.store.audit({
				at: Date.now(),
				principal: principalLabel(principal),
				op,
				target: bindTarget(agent),
				detail,
				ok,
			});
		try {
			if (!handler)
				fail("unsupported", `${op} is not available on ${this.o.machine()}`);
			const result = await handler({
				user: principal as VerifiedUser,
				agent,
				params,
			});
			audit(true, null);
			return result;
		} catch (e) {
			audit(false, JSON.stringify({ error: (e as Error).message }));
			throw e;
		}
	}

	private routesChildQueue(op: ActingOp, id: string) {
		const child = splitSubagentId(id);
		return (
			(op === "queue.withdraw" || op === "queue.promote") &&
			!!child &&
			!!this.o.registry.find(child.parentId)
		);
	}

	private async homeCheck(user: Principal, act: RelayedAct): Promise<string> {
		if (user.kind !== "human")
			fail(
				"forbidden",
				"only the human operator acts on agents of other machines",
			);
		if (!isActingOp(act.op)) fail("bad_request", "unknown acting op");
		if (!this.handlers.has(act.op))
			fail("unsupported", `${act.op} is not available on ${this.o.machine()}`);
		const scope = ACTING_SCOPE[act.op];
		if (scope === "machine" ? act.agent !== null : !act.agent)
			fail("bad_request", `${act.op}: wrong target`);
		if (
			act.agent !== null &&
			(splitAddress(act.agent) ||
				!(await this.hasLocalTarget(act.op, act.agent)))
		)
			fail("not_found", `no agent ${act.agent}`);
		return user.login;
	}

	private async hasLocalTarget(op: ActingOp, id: string): Promise<boolean> {
		if (isLocalSubagentId(id)) {
			if (op.startsWith("git.")) return false;
			if (op === "attachments.upload")
				return (await this.o.attachmentChild?.(id)) === true;
			if (op === "agents.command")
				return (await this.o.commandChild?.(id)) === true;
		}
		return !!this.o.registry.get(id) || this.routesChildQueue(op, id);
	}

	private async resolve(
		principal: Principal,
		op: ActingOp,
		target: ActTarget,
	): Promise<Resolved> {
		if (!isActingOp(op)) fail("bad_request", "unknown acting op");
		if (principal.kind !== "human") authorize(principal, op);
		if (ACTING_SCOPE[op] === "machine") {
			const m = target.machine ?? "";
			if (!m || m === this.o.machineId() || m === this.o.machine())
				return { remote: false, agent: null };
			const id = this.o.relay()?.machineIdOf(m) ?? null;
			if (!id) fail("not_found", `no machine ${m}`);
			return { remote: true, machineId: id, agent: null };
		}
		const address = splitAddress(target.agent ?? "");
		const localAddress = address?.machineId === this.o.machineId();
		const id = (localAddress ? address.localId : target.agent) ?? "";
		if (op.startsWith("git.") && splitSubagentId(id))
			fail("unsupported", "Child changes are read-only");
		if (!id) fail("bad_request", `${op}: agent required`);
		if ((!address || localAddress) && (await this.hasLocalTarget(op, id)))
			return { remote: false, agent: id };
		const child = splitSubagentId(id);
		const remoteChild =
			(op === "attachments.upload" || op === "agents.command") &&
			child &&
			!!this.o.registry.find(child.parentId);
		if (
			address &&
			!localAddress &&
			this.o.relay() &&
			(remoteChild || this.routesChildQueue(op, id) || this.o.registry.find(id))
		) {
			return {
				remote: true,
				machineId: address.machineId,
				agent: address.localId,
			};
		}
		fail("not_found", `no agent ${id}`);
	}

	private relay(): ActingRelay {
		const r = this.o.relay();
		if (!r) fail("unreachable", "no other machines are linked");
		return r;
	}
}
