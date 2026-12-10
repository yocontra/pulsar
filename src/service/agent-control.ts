/** Unified agent lifecycle control (`manage_agent`): policy gating, spawn/fork/handoff/stop/mode/resume/archive/unarchive. */

import { randomUUID } from "node:crypto";
import { parseAddress } from "../address.ts";
import type {
	LaunchHarness,
	LaunchParams,
	LaunchState,
	ManageAgentAction,
	ManageAgentParams,
	ManageAgentResult,
	StopResult,
} from "../http/wire.ts";
import { RpcError } from "../rpc.ts";
import type { Store } from "../store.ts";
import type { Agent } from "../types.ts";
import type { VerifiedUser } from "./acting.ts";
import type { Approvals } from "./approvals.ts";
import type { Caller, Principal } from "./caller.ts";
import type { CheckpointService } from "./checkpoints.ts";
import type { Controls } from "./controls.ts";
import type { EventBus } from "./events.ts";
import type { Inspector } from "./inspector.ts";
import { LAUNCH_HARNESSES } from "./launch.ts";
import type { Registry } from "./registry.ts";
import type { SessionHistory } from "./session-history.ts";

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

function isLaunchHarness(h: string): h is LaunchHarness {
	return Object.hasOwn(LAUNCH_HARNESSES, h);
}

export interface AgentControlDeps {
	store: Store;
	registry: Registry;
	approvals: Approvals;
	inspector: Inspector;
	controls: Controls;
	events: EventBus;
	sessionHistory: () => SessionHistory;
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

	constructor(deps: AgentControlDeps) {
		this.d = deps;
	}

	async execute(caller: Caller, raw: unknown): Promise<ManageAgentResult> {
		if (!raw || typeof raw !== "object" || Array.isArray(raw))
			throw new RpcError("bad_request", "manage_agent expects an object");
		const p = raw as Partial<ManageAgentParams>;
		const action = p.action;
		if (!action || !ACTIONS.has(action)) {
			throw new RpcError(
				"bad_request",
				`Unsupported manage_agent action "${String(action ?? "")}". Expected spawn, fork, handoff, stop, mode, resume, archive, unarchive, checkpoint, or restore.`,
			);
		}

		const callerAgent =
			caller.principal.kind === "agent" ? this.d.registry.self(caller) : null;

		let target: Agent | null = null;
		if (TARGETED_ACTIONS.has(action)) {
			const rawTarget = typeof p.target === "string" ? p.target : "";
			const parsed = parseAddress(rawTarget);
			if (parsed.kind !== "agent") {
				throw new RpcError(
					"bad_request",
					`manage_agent ${action} requires an agent:<name-or-id> target, got "${rawTarget}".`,
				);
			}
			target = this.resolveTarget(
				parsed.target,
				callerAgent ?? this.d.registry.operator(),
				action === "archive" || action === "unarchive" || action === "resume",
			);
			if (!target) {
				throw new RpcError("not_found", `No agent matches "${rawTarget}".`);
			}
		}

		// Policy gate when an agent invokes manage_agent (humans / CLI operators are already authorized).
		let approvedBy: "policy" | "operator" | "confirm" = "operator";
		if (callerAgent) {
			const policy = this.d.store.getAgentControlPolicy();
			if (policy === "deny") {
				throw new RpcError(
					"forbidden",
					"Agent control is disabled by operator policy (deny).",
				);
			}
			const autoAllowed =
				action !== "restore" &&
				policy === "auto-owned" &&
				(action === "spawn" ||
					(target !== null &&
						this.d.store.isDescendantAgent(callerAgent.id, target.id)));
			if (autoAllowed) {
				approvedBy = "policy";
			} else {
				const approvalInput: Record<string, unknown> = {
					action,
					requester: `agent:${callerAgent.name}`,
					requesterId: callerAgent.id,
					...(target
						? { target: `agent:${target.name}`, targetId: target.id }
						: {}),
					...(p.profile ? { profile: p.profile } : {}),
					...(p.machine ? { machine: p.machine } : {}),
					...(p.cwd ? { cwd: p.cwd } : {}),
					...(p.harness ? { harness: p.harness } : {}),
					...(p.worktree !== undefined ? { worktree: p.worktree } : {}),
					...(p.mode ? { mode: p.mode } : {}),
					...(p.branch ? { branch: p.branch } : {}),
					...(p.ref ? { ref: p.ref } : {}),
					...(p.label ? { label: p.label } : {}),
					...(p.prompt ? { prompt: p.prompt.slice(0, 240) } : {}),
				};
				const res = await this.d.approvals.askInternal(
					callerAgent,
					"pulsar.manage_agent",
					approvalInput,
					{ caller, timeoutMs: this.d.controlTimeoutMs },
				);
				if (res.decision !== "allow") {
					throw new RpcError(
						"forbidden",
						res.note
							? `Agent control denied by operator: ${res.note}`
							: `Agent control "${action}" denied by operator.`,
					);
				}
				approvedBy = "confirm";
			}
		}

		const ownerLogin = this.d.store.metaGet("pool_owner") ?? "operator";
		const actor: VerifiedUser = {
			kind: "human",
			login:
				caller.principal.kind === "human" ? caller.principal.login : ownerLogin,
			node: this.d.machineName(),
			verified: true,
		};

		switch (action) {
			case "archive": {
				const by =
					callerAgent?.id ??
					(caller.principal.kind === "human"
						? caller.principal.login
						: "terminal");
				this.d.store.archiveAgent(target!.id, by);
				this.d.events.emit("agent", {
					action: "update",
					agent: this.d.registry.view(target!),
				});
				return {
					ok: true,
					action,
					agentId: target!.id,
					detail: `Archived agent:${target!.name}`,
					approvedBy,
				};
			}
			case "unarchive": {
				this.d.store.unarchiveAgent(target!.id);
				this.d.events.emit("agent", {
					action: "update",
					agent: this.d.registry.view(target!),
				});
				return {
					ok: true,
					action,
					agentId: target!.id,
					detail: `Unarchived agent:${target!.name}`,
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
				if (!p.mode?.trim())
					throw new RpcError("bad_request", "manage_agent mode requires mode.");
				const res = await this.d.controls.setMode(target!, p.mode.trim());
				return {
					ok: res.result === "ok",
					action,
					agentId: target!.id,
					detail: `mode -> ${res.mode ?? p.mode.trim()} (${res.result})`,
					approvedBy,
				};
			}
			case "spawn": {
				const profile = p.profile ? this.d.store.getProfile(p.profile) : null;
				if (p.profile && !profile)
					throw new RpcError("not_found", `No launch profile "${p.profile}"`);
				const cwd = p.cwd ?? callerAgent?.cwd ?? null;
				if (!cwd)
					throw new RpcError(
						"bad_request",
						"manage_agent spawn requires cwd (folder path).",
					);
				const harness: LaunchHarness =
					p.harness && isLaunchHarness(p.harness)
						? p.harness
						: profile?.harness && isLaunchHarness(profile.harness)
							? profile.harness
							: callerAgent && isLaunchHarness(callerAgent.harness)
								? callerAgent.harness
								: "claude";
				const launchParams: LaunchParams = {
					nonce: randomUUID(),
					cwd,
					harness,
					workspace: p.worktree || profile?.worktree ? "worktree" : "current",
					...(p.profile ? { profile: p.profile } : {}),
					...(p.copyEnv !== undefined ? { copyEnv: p.copyEnv } : {}),
					...(p.branch ? { branch: p.branch } : {}),
					...(p.base ? { base: p.base } : {}),
					...(p.model ? { model: p.model } : {}),
					...(p.effort ? { effort: p.effort } : {}),
					...(p.name ? { name: p.name } : {}),
					...(p.tags?.length ? { tags: p.tags } : {}),
					...(p.prompt ? { prompt: p.prompt } : {}),
					...(callerAgent
						? { parentAgentId: callerAgent.id, lineageKind: "spawn" }
						: {}),
				};
				const state = await this.d.launchStart(
					actor,
					p.machine ?? null,
					launchParams,
				);
				return {
					ok: true,
					action,
					launchId: state.id,
					...(state.agentId ? { agentId: state.agentId } : {}),
					detail: `Launching ${harness} on ${state.machine} (${state.id})`,
					approvedBy,
				};
			}
			case "fork": {
				const cwd = p.cwd ?? target!.cwd;
				if (!cwd)
					throw new RpcError(
						"bad_request",
						`Cannot fork agent:${target!.name}: workspace folder is unknown.`,
					);
				const harness: LaunchHarness =
					p.harness && isLaunchHarness(p.harness)
						? p.harness
						: isLaunchHarness(target!.harness)
							? target!.harness
							: "claude";
				let brief = "";
				try {
					const inspected = await this.d.inspector.inspect(actor, target!.id, {
						view: "brief",
					});
					brief = inspected.text;
				} catch {
					// If no transcript exists yet, continue without briefing.
				}
				const forkRef = p.ref?.trim();
				let resolvedForkCp: string | undefined;
				if (forkRef) {
					if (p.worktree === false) {
						throw new RpcError(
							"bad_request",
							"Forking from a checkpoint requires an isolated worktree (omit worktree=false), or use action=restore.",
						);
					}
					const cp = this.d.store.getCheckpoint(forkRef, target!.id);
					if (!cp) {
						throw new RpcError(
							"not_found",
							`Checkpoint "${forkRef}" not found for agent:${target!.name}.`,
						);
					}
					resolvedForkCp = cp.id;
				}
				const forkHeader = `Forked from agent:${target!.name} (${target!.id}${target!.branch ? ` on ${target!.branch}` : ""}).`;
				const prompt = [forkHeader, brief, p.prompt?.trim()]
					.filter(Boolean)
					.join("\n\n");
				const launchParams: LaunchParams = {
					nonce: randomUUID(),
					cwd,
					harness,
					workspace: p.worktree === false ? "current" : "worktree",
					copyEnv: p.copyEnv ?? true,
					...(p.profile ? { profile: p.profile } : {}),
					...(p.branch ? { branch: p.branch } : {}),
					...(p.base || target!.branch
						? { base: p.base ?? target!.branch! }
						: {}),
					...(p.model ? { model: p.model } : {}),
					...(p.effort ? { effort: p.effort } : {}),
					...(p.name ? { name: p.name } : {}),
					...(resolvedForkCp ? { checkpointRef: resolvedForkCp } : {}),
					prompt,
					parentAgentId: target!.id,
					lineageKind: "fork",
				};
				const state = await this.d.launchStart(
					actor,
					p.machine ?? null,
					launchParams,
				);
				return {
					ok: true,
					action,
					launchId: state.id,
					...(state.agentId ? { agentId: state.agentId } : {}),
					detail: `Forking agent:${target!.name} -> ${state.id}`,
					approvedBy,
				};
			}
			case "handoff": {
				const cwd = p.cwd ?? target!.cwd;
				if (!cwd)
					throw new RpcError(
						"bad_request",
						`Cannot hand off agent:${target!.name}: workspace folder is unknown.`,
					);
				const harness: LaunchHarness =
					p.harness && isLaunchHarness(p.harness)
						? p.harness
						: isLaunchHarness(target!.harness)
							? target!.harness
							: "claude";
				let brief = "";
				try {
					const inspected = await this.d.inspector.inspect(actor, target!.id, {
						view: "brief",
					});
					brief = inspected.text;
				} catch {}
				const prompt = [
					`Taking over from agent:${target!.name} (${target!.id}).`,
					brief,
					p.prompt?.trim(),
				]
					.filter(Boolean)
					.join("\n\n");
				const launchParams: LaunchParams = {
					nonce: randomUUID(),
					cwd,
					harness,
					workspace: p.worktree ? "worktree" : "current",
					...(p.profile ? { profile: p.profile } : {}),
					...(p.copyEnv !== undefined ? { copyEnv: p.copyEnv } : {}),
					...(p.branch ? { branch: p.branch } : {}),
					...(p.base ? { base: p.base } : {}),
					...(p.model ? { model: p.model } : {}),
					...(p.effort ? { effort: p.effort } : {}),
					...(p.name ? { name: p.name } : {}),
					prompt,
					parentAgentId: target!.id,
					lineageKind: "handoff",
				};
				const state = await this.d.launchStart(
					actor,
					p.machine ?? null,
					launchParams,
				);
				return {
					ok: true,
					action,
					launchId: state.id,
					...(state.agentId ? { agentId: state.agentId } : {}),
					detail: `Handing off agent:${target!.name} -> ${state.id}`,
					approvedBy,
				};
			}
			case "resume": {
				const sessionId = target!.sessionId;
				const cwd = p.cwd ?? target!.cwd;
				const targetHarness = target!.harness;
				if (!sessionId || !cwd || !isLaunchHarness(targetHarness)) {
					throw new RpcError(
						"bad_request",
						`agent:${target!.name} cannot be resumed automatically (missing sessionId, cwd, or launchable harness).`,
					);
				}
				const launchParams: LaunchParams = {
					nonce: randomUUID(),
					cwd,
					harness: targetHarness,
					workspace: "current",
					resumeSessionId: sessionId,
				};
				const state = await this.d.launchStart(
					actor,
					p.machine ?? null,
					launchParams,
				);
				this.d.store.unarchiveAgent(target!.id);
				return {
					ok: true,
					action,
					agentId: target!.id,
					launchId: state.id,
					detail: `Resuming agent:${target!.name} (${state.id})`,
					approvedBy,
				};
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
					...(cp ? { checkpoint: cp } : {}),
					detail: cp
						? `Saved checkpoint ${cp.id}${cp.label ? ` (${cp.label})` : ""} · ${cp.filesChanged} file${cp.filesChanged === 1 ? "" : "s"}`
						: "Checkpoint skipped",
					approvedBy,
				};
			}
			case "restore": {
				const ref = p.ref?.trim();
				if (!ref)
					throw new RpcError(
						"bad_request",
						"manage_agent restore requires ref (checkpoint id or git ref).",
					);
				const res = await this.d.checkpoints.restoreCheckpoint(target!, ref);
				return {
					ok: true,
					action,
					agentId: target!.id,
					checkpoint: res.checkpoint,
					...(res.backupCheckpoint
						? { backupCheckpoint: res.backupCheckpoint }
						: {}),
					filesRestored: res.filesRestored,
					detail: `Restored ${res.filesRestored} file${res.filesRestored === 1 ? "" : "s"} to ${res.checkpoint.id}${res.backupCheckpoint ? ` (backup ${res.backupCheckpoint.id})` : ""}`,
					approvedBy,
				};
			}
		}
	}

	private resolveTarget(
		target: string,
		as: Agent,
		includeSaved: boolean,
	): Agent | null {
		const live = this.d.registry.resolveAgentAddress(target, as);
		if (live.length === 1) return live[0]!;
		if (live.length > 1) {
			throw new RpcError(
				"bad_request",
				`Target "agent:${target}" matches multiple agents; use the exact agent id.`,
			);
		}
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
