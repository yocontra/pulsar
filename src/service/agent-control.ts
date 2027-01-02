import { randomUUID } from "node:crypto";
import { parseAddress } from "../address.ts";
import { canConvert } from "../convert/harnesses.ts";
import type {
	LaunchHarness,
	LaunchParams,
	LaunchState,
	ManageAgentAction,
	ManageAgentParams,
	ManageAgentResult,
	StopResult,
} from "../http/wire.ts";
import { fail } from "../rpc.ts";
import type { Store } from "../store.ts";
import type { Agent } from "../types.ts";
import type { VerifiedUser } from "./acting.ts";
import type { Approvals } from "./approvals.ts";
import type { Caller, Principal } from "./caller.ts";
import type { CheckpointService } from "./checkpoints.ts";
import type { Controls } from "./controls.ts";
import type { EventBus } from "./events.ts";
import type { Inspector } from "./inspector.ts";
import type { NativeConversation } from "./launch.ts";
import { LAUNCH_HARNESSES } from "./launch.ts";
import type { Registry } from "./registry.ts";
import type { SessionHistory } from "./session-history.ts";
import { defined, isRecord } from "./util.ts";

const ACTIONS = new Set<ManageAgentAction>([
	"spawn",
	"fork",
	"handoff",
	"stop",
	"mode",
	"resume",
	"archive",
	"unarchive",
	"checkpoint",
	"restore",
]);

const TARGETED_ACTIONS = new Set<ManageAgentAction>([
	"fork",
	"handoff",
	"stop",
	"mode",
	"resume",
	"archive",
	"unarchive",
	"checkpoint",
	"restore",
]);

const isLaunchHarness = (h: string): h is LaunchHarness =>
	Object.hasOwn(LAUNCH_HARNESSES, h);

const harnessFor = (
	...candidates: (string | null | undefined)[]
): LaunchHarness =>
	candidates.find((c): c is LaunchHarness => !!c && isLaunchHarness(c)) ??
	"claude";

const plural = (n: number, word: string) => `${n} ${word}${n === 1 ? "" : "s"}`;

export interface AgentControlDeps {
	store: Store;
	registry: Registry;
	approvals: Approvals;
	inspector: Inspector;
	controls: Controls;
	events: EventBus;
	sessionHistory: () => SessionHistory;
	conversation: (as: Principal, id: string) => Promise<NativeConversation>;
	checkpoints: CheckpointService;
	machineName: () => string;
	launchStart: (
		user: VerifiedUser,
		machine: string | null,
		params: LaunchParams,
	) => Promise<LaunchState>;
	stopAgent: (principal: Principal, id: string) => Promise<StopResult>;
	controlTimeoutMs?: number;
}

export class AgentControl {
	private readonly d: AgentControlDeps;

	constructor(d: AgentControlDeps) {
		this.d = d;
	}

	async execute(caller: Caller, raw: unknown): Promise<ManageAgentResult> {
		if (!isRecord(raw)) fail("bad_request", "manage_agent expects an object");
		const p = raw as Partial<ManageAgentParams>;
		const action = p.action;
		if (!action || !ACTIONS.has(action))
			fail(
				"bad_request",
				`Unsupported manage_agent action "${String(action ?? "")}". Expected spawn, fork, handoff, stop, mode, resume, archive, unarchive, checkpoint, or restore.`,
			);

		const callerAgent =
			caller.principal.kind === "agent" ? this.d.registry.self(caller) : null;

		let target: Agent | null = null;
		if (TARGETED_ACTIONS.has(action)) {
			const rawTarget = typeof p.target === "string" ? p.target : "";
			const parsed = parseAddress(rawTarget);
			if (parsed.kind !== "agent")
				fail(
					"bad_request",
					`manage_agent ${action} requires an agent:<name-or-id> target, got "${rawTarget}".`,
				);
			target = this.resolveTarget(
				parsed.target,
				callerAgent ?? this.d.registry.operator(),
				action === "archive" || action === "unarchive" || action === "resume",
			);
			if (!target) fail("not_found", `No agent matches "${rawTarget}".`);
		}

		const approvedBy = await this.authorizePolicy(
			caller,
			callerAgent,
			action,
			target,
			p,
		);
		const ownerLogin = this.d.store.metaGet("pool_owner") ?? "operator";
		const actor: VerifiedUser = {
			kind: "human",
			login:
				caller.principal.kind === "human" ? caller.principal.login : ownerLogin,
			node: this.d.machineName(),
			verified: true,
		};

		switch (action) {
			case "archive":
			case "unarchive": {
				if (action === "archive") {
					const by =
						callerAgent?.id ??
						(caller.principal.kind === "human"
							? caller.principal.login
							: "terminal");
					this.d.store.archiveAgent(target!.id, by);
				} else this.d.store.unarchiveAgent(target!.id);
				this.d.events.emit("agent", {
					action: "update",
					agent: this.d.registry.view(target!),
				});
				return {
					ok: true,
					action,
					agentId: target!.id,
					detail: `${action === "archive" ? "Archived" : "Unarchived"} agent:${target!.name}`,
					approvedBy,
				};
			}
			case "stop": {
				const stopped = await this.d.stopAgent(actor, target!.id);
				return {
					ok: stopped.result === "interrupted" || stopped.result === "pending",
					action,
					agentId: target!.id,
					detail: `${stopped.result} via ${stopped.via}${stopped.detail ? ` (${stopped.detail})` : ""}`,
					approvedBy,
				};
			}
			case "mode": {
				const mode = p.mode?.trim();
				if (!mode) fail("bad_request", "manage_agent mode requires mode.");
				const res = await this.d.controls.setMode(target!, mode);
				return {
					ok: res.result === "ok",
					action,
					agentId: target!.id,
					detail: `mode -> ${res.mode ?? mode} (${res.result})`,
					approvedBy,
				};
			}
			case "spawn": {
				const profile = p.profile ? this.d.store.getProfile(p.profile) : null;
				if (p.profile && !profile)
					fail("not_found", `No launch profile "${p.profile}"`);
				const cwd = p.cwd ?? callerAgent?.cwd ?? null;
				if (!cwd)
					fail("bad_request", "manage_agent spawn requires cwd (folder path).");
				const harness = harnessFor(
					p.harness,
					profile?.harness,
					callerAgent?.harness,
				);
				return this.startLaunch(
					actor,
					action,
					p,
					{
						cwd,
						harness,
						workspace: p.worktree || profile?.worktree ? "worktree" : "current",
						...defined({
							profile: p.profile || undefined,
							copyEnv: p.copyEnv,
							branch: p.branch || undefined,
							base: p.base || undefined,
							model: p.model || undefined,
							effort: p.effort || undefined,
							name: p.name || undefined,
							tags: p.tags?.length ? p.tags : undefined,
							prompt: p.prompt || undefined,
							parentAgentId: callerAgent?.id,
							lineageKind: callerAgent ? ("spawn" as const) : undefined,
						}),
					},
					(st) => `Launching ${harness} on ${st.machine} (${st.id})`,
					approvedBy,
				);
			}
			case "fork":
			case "handoff":
				return this.forkOrHandoff(actor, action, target!, p, approvedBy);
			case "resume": {
				const sessionId = target!.sessionId;
				const cwd = p.cwd ?? target!.cwd;
				if (!sessionId || !cwd || !isLaunchHarness(target!.harness))
					fail(
						"bad_request",
						`agent:${target!.name} cannot be resumed automatically (missing sessionId, cwd, or launchable harness).`,
					);
				const out = await this.startLaunch(
					actor,
					action,
					p,
					{
						cwd,
						harness: target!.harness,
						workspace: "current",
						resumeSessionId: sessionId,
					},
					(st) => `Resuming agent:${target!.name} (${st.id})`,
					approvedBy,
					target!.id,
				);
				this.d.store.unarchiveAgent(target!.id);
				return out;
			}
			case "checkpoint": {
				const cp = await this.d.checkpoints.createCheckpoint(target!, {
					label: p.label?.trim() || undefined,
					turnId: p.turnId,
					eventId: p.eventId,
					dedupe: false,
					strict: true,
					lane: "user",
				});
				return {
					ok: Boolean(cp),
					action,
					agentId: target!.id,
					...defined({ checkpoint: cp ?? undefined }),
					detail: cp
						? `Saved checkpoint ${cp.id}${cp.label ? ` (${cp.label})` : ""} · ${plural(cp.filesChanged, "file")}`
						: "Checkpoint skipped",
					approvedBy,
				};
			}
			case "restore": {
				const ref = p.ref?.trim();
				if (!ref)
					fail(
						"bad_request",
						"manage_agent restore requires ref (checkpoint id or git ref).",
					);
				const res = await this.d.checkpoints.restoreCheckpoint(target!, ref);
				return {
					ok: true,
					action,
					agentId: target!.id,
					checkpoint: res.checkpoint,
					...defined({ backupCheckpoint: res.backupCheckpoint ?? undefined }),
					filesRestored: res.filesRestored,
					detail: `Restored ${plural(res.filesRestored, "file")} to ${res.checkpoint.id}${res.backupCheckpoint ? ` (backup ${res.backupCheckpoint.id})` : ""}`,
					approvedBy,
				};
			}
		}
	}

	private async startLaunch(
		actor: VerifiedUser,
		action: "spawn" | "fork" | "handoff" | "resume",
		p: Partial<ManageAgentParams>,
		fields: Omit<LaunchParams, "nonce">,
		detail: (state: LaunchState) => string,
		approvedBy: "policy" | "operator" | "confirm",
		fixedAgentId?: string,
	): Promise<ManageAgentResult> {
		const state = await this.d.launchStart(actor, p.machine ?? null, {
			nonce: randomUUID(),
			...fields,
		});
		return {
			ok: true,
			action,
			launchId: state.id,
			...defined({ agentId: fixedAgentId ?? state.agentId ?? undefined }),
			detail: detail(state),
			approvedBy,
		};
	}

	private async authorizePolicy(
		caller: Caller,
		callerAgent: Agent | null,
		action: ManageAgentAction,
		target: Agent | null,
		p: Partial<ManageAgentParams>,
	): Promise<"policy" | "operator" | "confirm"> {
		if (!callerAgent) return "operator";
		const policy = this.d.store.getAgentControlPolicy();
		if (policy === "deny")
			fail("forbidden", "Agent control is disabled by operator policy (deny).");
		if (
			action !== "restore" &&
			policy === "auto-owned" &&
			(action === "spawn" ||
				(target !== null &&
					this.d.store.isDescendantAgent(callerAgent.id, target.id)))
		)
			return "policy";
		const approvalInput: Record<string, unknown> = {
			action,
			requester: `agent:${callerAgent.name}`,
			requesterId: callerAgent.id,
			...(target
				? { target: `agent:${target.name}`, targetId: target.id }
				: {}),
			...defined({
				profile: p.profile || undefined,
				machine: p.machine || undefined,
				cwd: p.cwd || undefined,
				harness: p.harness || undefined,
				worktree: p.worktree,
				mode: p.mode || undefined,
				branch: p.branch || undefined,
				ref: p.ref || undefined,
				label: p.label || undefined,
				prompt: p.prompt ? p.prompt.slice(0, 240) : undefined,
			}),
		};
		const res = await this.d.approvals.askInternal(
			callerAgent,
			"pulsar.manage_agent",
			approvalInput,
			{ caller, timeoutMs: this.d.controlTimeoutMs },
		);
		if (res.decision !== "allow")
			fail(
				"forbidden",
				res.note
					? `Agent control denied by operator: ${res.note}`
					: `Agent control "${action}" denied by operator.`,
			);
		return "confirm";
	}

	private async forkOrHandoff(
		actor: VerifiedUser,
		action: "fork" | "handoff",
		target: Agent,
		p: Partial<ManageAgentParams>,
		approvedBy: "policy" | "operator" | "confirm",
	): Promise<ManageAgentResult> {
		const cwd = p.cwd ?? target.cwd;
		if (!cwd)
			fail(
				"bad_request",
				`Cannot ${action === "fork" ? "fork" : "hand off"} agent:${target.name}: workspace folder is unknown.`,
			);
		const harness = harnessFor(p.harness, target.harness);
		// The whole conversation when both harnesses allow it, else a brief. The
		// conversation is newer than the files of a checkpoint.
		const convert =
			!(action === "fork" && p.ref?.trim()) &&
			canConvert(harness) &&
			(!p.machine ||
				p.machine.toLowerCase() === this.d.machineName().toLowerCase()) &&
			(await this.d.conversation(actor, target.id).then(
				() => true,
				() => false,
			));
		let brief = "";
		if (!convert)
			try {
				brief = (
					await this.d.inspector.inspect(actor, target.id, { view: "brief" })
				).text;
			} catch {}
		let checkpointRef: string | undefined;
		if (action === "fork" && p.ref?.trim()) {
			const forkRef = p.ref.trim();
			if (p.worktree === false)
				fail(
					"bad_request",
					"Forking from a checkpoint requires an isolated worktree (omit worktree=false), or use action=restore.",
				);
			const cp = this.d.store.getCheckpoint(forkRef, target.id);
			if (!cp)
				fail(
					"not_found",
					`Checkpoint "${forkRef}" not found for agent:${target.name}.`,
				);
			checkpointRef = cp.id;
		}
		const header =
			action === "fork"
				? `Forked from agent:${target.name} (${target.id}${target.branch ? ` on ${target.branch}` : ""}).`
				: `Taking over from agent:${target.name} (${target.id}).`;
		const workspace =
			action === "fork"
				? p.worktree === false
					? "current"
					: "worktree"
				: p.worktree
					? "worktree"
					: "current";
		return this.startLaunch(
			actor,
			action,
			p,
			{
				cwd,
				harness,
				workspace,
				...(action === "fork"
					? { copyEnv: p.copyEnv ?? true }
					: defined({ copyEnv: p.copyEnv })),
				...defined({
					profile: p.profile || undefined,
					branch: p.branch || undefined,
					base:
						action === "fork"
							? (p.base ?? target.branch ?? undefined)
							: p.base || undefined,
					model: p.model || undefined,
					effort: p.effort || undefined,
					name: p.name || undefined,
					checkpointRef,
				}),
				prompt: [
					header,
					brief,
					p.prompt?.trim() ||
						(convert && action === "handoff" && "Continue its work."),
				]
					.filter(Boolean)
					.join("\n\n"),
				parentAgentId: target.id,
				lineageKind: action,
				...(convert ? { convert: true as const } : {}),
			},
			(st) =>
				`${action === "fork" ? "Forking" : "Handing off"} agent:${target.name} -> ${st.id} (${convert ? "full conversation" : "brief only: Pulsar cannot convert this conversation for the new agent"})`,
			approvedBy,
		);
	}

	private resolveTarget(
		target: string,
		as: Agent,
		includeSaved: boolean,
	): Agent | null {
		const live = this.d.registry.resolveAgentAddress(target, as);
		if (live.length === 1) return live[0]!;
		if (live.length > 1)
			fail(
				"bad_request",
				`Target "agent:${target}" matches multiple agents; use the exact agent id.`,
			);
		if (!includeSaved) return null;
		const history = this.d.sessionHistory();
		const byId = history.get(target);
		if (byId) return byId;
		const hit = history
			.search(target, [], 50)
			.find((a) => a.name.toLowerCase() === target.toLowerCase());
		return hit ? (history.get(hit.id) ?? null) : null;
	}
}
