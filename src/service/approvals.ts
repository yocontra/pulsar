import { randomUUID } from "node:crypto";
import { canonicalJson, sha256hex } from "../canonical.ts";
import { recordedAntigravityMode } from "../harnesses/antigravity-mode.ts";
import {
	ANTIGRAVITY_EDIT_TOOLS,
	antigravityToolPath,
	isPathInsideWorkspaces,
	matchesAntigravityRule,
} from "../harnesses/antigravity-permission.ts";
import type {
	HarnessDriver,
	HookDecision,
	LocalAnswerCheck,
	PromptRef,
} from "../harnesses/types.ts";
import type {
	Approval,
	ApprovalDecision,
	ApprovalState,
	DecideResponse,
	GuardrailHit,
	InteractionAnswer,
	InteractionKind,
	InteractionPrompt,
	PasskeyInfo,
	SecurityNotice,
	UserSessionInfo,
	YoloResult,
} from "../http/wire.ts";
import { operatorName } from "../human-tag.ts";
import { fail, RpcError } from "../rpc.ts";
import type { Store } from "../store.ts";
import type { Agent } from "../types.ts";
import { authorize } from "./authorize.ts";
import {
	type Caller,
	type Principal,
	principalLabel,
	requesterOf,
} from "./caller.ts";
import type { EventBus } from "./events.ts";
import { extractCommandText, type GuardrailsService } from "./guardrails.ts";
import {
	answerApproves,
	answerHash,
	answerLabel,
	cleanAnswer,
	cleanPrompt,
	needsDetail,
	redactAnswer,
} from "./interactions.ts";
import {
	type ApprovalBinding,
	type Passkeys,
	proverLabel,
	proverMethod,
	type RelyingParty,
	type Signer,
} from "./passkeys.ts";
import { isAddress, type RemoteApprovals } from "./pool.ts";
import { type Confirmed, spendConfirmed } from "./presence.ts";
import type { Registry } from "./registry.ts";
import { archiveAddress } from "./session-history.ts";
import { defined, safeJsonParse } from "./util.ts";

export type { HookDecision };

/** The provider confirmed that its prompt left the pending list. */
export const NATIVE_PROMPT_CLOSED = Symbol("native-prompt-closed");

export type InteractionAdapter = NonNullable<HarnessDriver["interactions"]>;

export interface InteractionRequest {
	ref: string;
	kind: InteractionKind;
	tool: string;
	input: Record<string, unknown>;
	prompt: InteractionPrompt | null;
	sessionRules: string[] | null;
	timeoutMs: number | null;
	readOnly?: boolean;
}

export interface InteractionResult {
	decision: ApprovalDecision;
	answer: InteractionAnswer | null;
	note: string | null;
}

export interface ApprovalRequest {
	sessionId: string;
	promptId: string | null;
	tool: string;
	input: Record<string, unknown>;
	suggestions: unknown[];
	cwd: string | null;
	transcriptPath: string | null;
	hookTimeoutS?: number | null;
	elapsedMs?: number;
}

export interface ApprovalsOptions {
	store: Store;
	registry: Registry;
	events: EventBus;
	passkeys: Passkeys;
	guardrails?: GuardrailsService;
	timeoutMs?: number;
	pollMs?: number;
	answerable?: () => boolean;
	appServed?: () => boolean;
	probe?: (agent: Agent, prompt: PromptRef) => LocalAnswerCheck | null;
	adapter?: (agent: Agent) => InteractionAdapter | null;
	now?: () => number;
}

/** Pre-`--timeout` Claude hook permission timeout: under Claude's 600 s limit. */
export const APPROVAL_TIMEOUT_MS = 540_000;
/** Interactive prompts from pre-`--timeout` hooks: under hook's 3600 s limit. */
export const INTERACTION_TIMEOUT_MS = 3_540_000;

const MAX_TIMER_MS = 2 ** 31 - 1;

/** Deadline before Claude kills the hook so the hook can print the app's answer. */
export function approvalDeadlineMs(
	hookTimeoutS: number | null | undefined,
	fallback: number,
): number {
	if (!hookTimeoutS) return fallback;
	const ms = hookTimeoutS * 1000;
	return Math.min(MAX_TIMER_MS, Math.max(ms - 60_000, ms * 0.9));
}

const MAX_ASK_MS = 86_400_000;
const MIN_LEFT_MS = 5_000;

type Row = Record<string, string | number | null>;

const TERMINAL_GAP_MS = 60_000;

type ProviderReply = (result: InteractionResult) => Promise<boolean>;

interface Waiting {
	providerReply?: ProviderReply;
	resolve: (d: InteractionResult | null) => void;
	timer: NodeJS.Timeout;
	check: LocalAnswerCheck | null;
	hook?: {
		agentId: string;
		promptId: string | null;
		tool: string;
		inputHash: string;
		overlap: boolean;
	};
	off: () => void;
}

const LABEL: Record<ApprovalDecision, string> = {
	"allow-once": "Allowed once",
	"allow-session": "Allowed for session",
	deny: "Denied",
	answer: "Answered",
};

/** The narrow part of Claude's suggestions: rules and directories, for this session only. */
/** Tools whose "allow for session" may be accept-edits mode. */
const EDIT_TOOLS = new Set(["Edit", "Write", "MultiEdit", "NotebookEdit"]);

export function sessionGrant(
	suggestions: unknown[],
	tool = "",
): unknown[] | null {
	const out = suggestions.flatMap<unknown>((s) => {
		const t = (s as { type?: unknown })?.type;
		if (t === "antigravityRules") {
			const rules = Array.isArray((s as { rules?: unknown }).rules)
				? (s as { rules: unknown[] }).rules
						.filter(
							(r): r is string =>
								typeof r === "string" && r.length > 0 && r.length <= 200,
						)
						.slice(0, 10)
				: [];
			return rules.length ? [{ type: "antigravityRules", rules }] : [];
		}
		return (t === "addRules" &&
			(s as { behavior?: unknown }).behavior === "allow") ||
			t === "addDirectories" ||
			// Edits: Claude offers "allow all edits during this session" as
			// accept-edits mode. Only on an edit prompt (a Bash prompt's
			// session grant must not switch on edit mode), and never a wider
			// mode (bypassPermissions).
			(t === "setMode" &&
				EDIT_TOOLS.has(tool) &&
				(s as { mode?: unknown }).mode === "acceptEdits")
			? [{ ...(s as object), destination: "session" }]
			: [];
	});
	return out.length ? out : null;
}

/** "Bash(git init *)", "directory /repo": what a session grant adds. */
export function grantRules(grant: unknown[] | null): string[] | null {
	if (!grant) return null;
	return grant.flatMap((g) => {
		const e = g as {
			type?: string;
			rules?: unknown[];
			directories?: string[];
			mode?: string;
		};
		if (e.type === "antigravityRules")
			return (e.rules ?? []).filter((r): r is string => typeof r === "string");
		if (e.type === "setMode") return [`all edits (${e.mode})`];
		if (e.type === "addDirectories")
			return (e.directories ?? []).map((d) => `directory ${d}`);
		return (
			(e.rules as { toolName?: string; ruleContent?: string }[] | undefined) ??
			[]
		).map((r) =>
			r.ruleContent ? `${r.toolName}(${r.ruleContent})` : String(r.toolName),
		);
	});
}

function hhmm(at: number) {
	const d = new Date(at);
	return `${String(d.getHours()).padStart(2, "0")}:${String(d.getMinutes()).padStart(2, "0")}`;
}

export class Approvals {
	remote: RemoteApprovals | null = null;
	private waiting = new Map<string, Waiting>();
	private readonly providerReplies = new Set<string>();
	private poll: NodeJS.Timeout | null = null;
	private readonly o: Pick<
		ApprovalsOptions,
		"store" | "registry" | "events" | "passkeys" | "probe" | "adapter"
	>;
	private readonly timeoutMs: number;
	private readonly pollMs: number;
	private readonly now: () => number;
	private readonly answerable: () => boolean;
	private checking = false;
	stopping = false;
	private oldHooks = new Map<string, string>();
	private antigravityGrants = new Map<string, Set<string>>();
	private readonly guardrails?: GuardrailsService;
	private guardrailHits = new Map<string, GuardrailHit>();
	/** Sessions (by root agent id) with daemon-level YOLO auto-approve enabled. */
	private yoloAgents = new Set<string>();

	constructor(opts: ApprovalsOptions) {
		this.o = opts;
		this.guardrails = opts.guardrails;
		this.timeoutMs = opts.timeoutMs ?? APPROVAL_TIMEOUT_MS;
		this.pollMs = opts.pollMs ?? 500;
		this.now = opts.now ?? Date.now;
		this.answerable =
			opts.answerable ??
			(() => (opts.appServed?.() ?? true) && this.o.passkeys.any());
	}

	canAnswer(): boolean {
		return this.answerable();
	}

	notice(kind: SecurityNotice["kind"], message: string) {
		this.o.events.emit("security", {
			kind,
			message,
			node: this.o.registry.machine,
			at: this.now(),
		});
	}

	passkeyAdded(p: Principal, info: PasskeyInfo) {
		this.audit(p, "passkeys.register", info.id, { label: info.label });
		this.notice(
			"passkey-added",
			`New passkey '${info.label}' added on ${this.o.registry.machine}`,
		);
	}

	removePasskey(p: Principal, id: string, confirmed?: Confirmed): boolean {
		try {
			authorize(p, "passkeys.remove");
			if (p.kind !== "human" && !spendConfirmed(confirmed, "passkeys.remove"))
				fail(
					"forbidden",
					"removing a passkey needs you to confirm it (Touch ID or the app)",
				);
		} catch (e) {
			this.audit(p, "passkeys.remove", id, { refused: "principal" }, false);
			throw e;
		}
		const label = this.o.passkeys.list().find((k) => k.id === id)?.label;
		const removed = this.o.passkeys.remove(id);
		this.audit(p, "passkeys.remove", id, { removed, label }, removed);
		if (removed)
			this.notice(
				"passkey-removed",
				`Passkey '${label ?? id.slice(0, 8)}' removed on ${this.o.registry.machine}`,
			);
		return removed;
	}

	listPasskeys(p: Principal): PasskeyInfo[] {
		authorize(p, "passkeys.list");
		return this.o.passkeys.list();
	}

	/** Expire leftover pending/awaiting-provider rows once this daemon owns the socket. */
	expireStale() {
		const now = this.now();
		for (const r of this.o.store.all(
			"SELECT id FROM approvals WHERE state = 'pending'",
		)) {
			const id = String(r.id);
			if (!this.waiting.has(id))
				this.o.store.run(
					"UPDATE approvals SET state = 'expired', answered_by = 'restart', decided_at = ? WHERE id = ? AND state = 'pending'",
					now,
					id,
				);
		}
		for (const r of this.o.store.all(
			"SELECT id FROM approvals WHERE state = 'awaiting-provider'",
		)) {
			const id = String(r.id);
			if (!this.providerReplies.has(id))
				this.providerFinished(id, "provider-unconfirmed");
		}
	}

	get passkeys(): Passkeys {
		return this.o.passkeys;
	}

	stop() {
		this.stopping = true;
		for (const id of this.providerReplies)
			this.providerFinished(id, "provider-unconfirmed");
		for (const id of [...this.waiting.keys()])
			this.finish(id, "expired", { answeredBy: "stopped" }, null);
		if (this.poll) clearInterval(this.poll);
		this.poll = null;
	}

	/** Writes an audit row. */
	audit(
		principal: Principal,
		op: string,
		target: string | null,
		detail: unknown,
		ok = true,
	) {
		this.o.store.audit({
			at: this.now(),
			principal: principalLabel(principal),
			op,
			target,
			detail: detail === undefined ? null : JSON.stringify(detail),
			ok,
		});
	}

	private rootAgent(agent: Agent): { root: Agent; chain: Set<string> } {
		let root = agent;
		const chain = new Set<string>([agent.id]);
		while (root.meta.subagentOf && !chain.has(root.meta.subagentOf)) {
			chain.add(root.meta.subagentOf);
			const next = this.o.registry.get(root.meta.subagentOf);
			if (!next) break;
			root = next;
		}
		return { root, chain };
	}

	private rootAgentId(agentId: string): string {
		const agent = this.o.registry.get(agentId);
		if (agent) return this.rootAgent(agent).root.id;
		const sub = agentId.indexOf("/sub:");
		return sub > 0 ? agentId.slice(0, sub) : agentId;
	}

	/** Whether daemon-level YOLO auto-approve is active for this session or its root. */
	isYolo(agentId: string): boolean {
		if (this.yoloAgents.size > 500) {
			for (const id of this.yoloAgents) {
				const agent = this.o.registry.get(id);
				if (!agent || agent.status === "gone") {
					this.yoloAgents.delete(id);
					if (agent) delete agent.meta.yolo;
				}
			}
		}
		return this.yoloAgents.has(this.rootAgentId(agentId));
	}

	/** Toggle daemon-level YOLO auto-approve for a root agent (and drain pending permission cards when enabled). */
	setYolo(agentId: string, enabled: boolean, actor: Principal): YoloResult {
		if (actor.kind === "agent")
			fail("forbidden", "agents cannot toggle YOLO auto-approve");
		const agent = this.o.registry.get(agentId);
		if (!agent || agent.status === "gone")
			fail("not_found", `no agent ${agentId}`);
		const { root } = this.rootAgent(agent);
		if (enabled) {
			this.yoloAgents.add(root.id);
			root.meta.yolo = "1";
		} else {
			this.yoloAgents.delete(root.id);
			delete root.meta.yolo;
		}
		this.o.events.emit("agent", {
			action: "update",
			agent: this.o.registry.view(root),
		});
		this.audit(actor, enabled ? "yolo.enable" : "yolo.disable", root.id, {
			enabled,
		});
		let approvedPending = 0;
		if (enabled) {
			const human = actor.kind === "human" ? actor : null;
			const on = human ? proverLabel(human) : this.o.registry.machine;
			const by = human
				? operatorName(human.name ?? null, human.login)
				: "terminal";
			const result: InteractionResult = {
				decision: "allow-once",
				answer: null,
				note: null,
			};
			for (const [id, w] of [...this.waiting]) {
				const row = this.row(id);
				if (!row) continue;
				if (
					row.state !== "pending" ||
					row.kind !== "permission" ||
					row.source === "readonly" ||
					row.source === "presence" ||
					row.source === "internal" ||
					this.guardrailHits.get(id)?.action === "confirm" ||
					this.rootAgentId(String(row.agent_id)) !== root.id
				)
					continue;
				const providerReply = w.providerReply;
				const won = this.finish(
					id,
					providerReply ? "awaiting-provider" : "allowed",
					{
						answeredBy: "yolo",
						decision: "allow-once",
						by,
						signer: {
							credentialId: "yolo",
							device: this.o.registry.machine,
							method: "auto-approve",
						},
						on,
					},
					result,
				);
				if (!won) continue;
				approvedPending++;
				if (providerReply) {
					this.providerReplies.add(id);
					void Promise.resolve()
						.then(() => !this.stopping && providerReply(result))
						.then(
							(ok) =>
								this.providerFinished(
									id,
									ok ? "allowed" : "provider-unconfirmed",
								),
							() => this.providerFinished(id, "provider-unconfirmed"),
						);
				}
			}
		}
		return { agentId: root.id, yolo: enabled, approvedPending };
	}

	private checkGuardrails(
		agent: Agent,
		caller: Caller,
		req: Pick<ApprovalRequest, "tool" | "input">,
	): { deny: HookDecision } | { hit: GuardrailHit | null } {
		const cmd = this.guardrails
			? extractCommandText(req.tool, req.input)
			: null;
		const hit = cmd && this.guardrails ? this.guardrails.evaluate(cmd) : null;
		if (hit?.action === "deny") {
			this.audit(caller.principal, "guardrail.deny", agent.id, {
				tool: req.tool,
				ruleId: hit.ruleId,
				pattern: hit.pattern,
				command: cmd,
			});
			this.notice(
				"guardrail",
				`Blocked ${agent.name} command matching guardrail "${hit.pattern}"`,
			);
			return {
				deny: {
					behavior: "deny",
					message: hit.reason
						? `Blocked by Pulsar guardrail (${hit.pattern}): ${hit.reason}`
						: `Blocked by Pulsar guardrail (${hit.pattern})`,
				},
			};
		}
		return { hit };
	}

	/**
	 * `approval.request` from a hook: stores the prompt and resolves with the
	 * decision, or null when the local prompt should decide (timeout, answered
	 * there, daemon stopping). Interactive tools (the driver's `interactions`)
	 * are stored with their kind and typed prompt, and the app's answer goes
	 * back as the hook decision the driver builds.
	 */
	async request(
		caller: Caller,
		req: ApprovalRequest,
	): Promise<HookDecision | null> {
		const agent = this.caller(caller, "approval.request");
		if (req.hookTimeoutS) this.oldHooks.delete(req.sessionId);
		else if (agent.harness === "claude") {
			this.oldHooks.delete(req.sessionId);
			this.oldHooks.set(req.sessionId, agent.id);
			// Bounded: the oldest session goes first.
			if (this.oldHooks.size > 500)
				this.oldHooks.delete(this.oldHooks.keys().next().value!);
		}
		const guardrail = this.checkGuardrails(agent, caller, req);
		if ("deny" in guardrail) return guardrail.deny;
		const guardrailHit = guardrail.hit;
		const forceConfirm = guardrailHit?.action === "confirm";
		const { root, chain } = this.rootAgent(agent);
		if (agent.harness === "antigravity" && !forceConfirm) {
			const mode =
				agent.meta.mode ??
				(root !== agent ? root.meta.mode : undefined) ??
				(root.meta.acp === "1"
					? null
					: await recordedAntigravityMode(root).catch(() => null));
			if (mode === "auto") return null;
			if (mode === "accept-edits" && ANTIGRAVITY_EDIT_TOOLS.has(req.tool)) {
				const path = antigravityToolPath(req.input);
				const rootCwd = req.cwd ?? agent.cwd;
				if (path && rootCwd && isPathInsideWorkspaces(path, [rootCwd], rootCwd))
					return null;
			}
			for (const id of chain) {
				const cached = this.antigravityGrants.get(id);
				if (!cached) continue;
				for (const rule of cached) {
					if (matchesAntigravityRule(rule, req.tool, req.input)) {
						return {
							behavior: "allow",
							updatedPermissions: [{ type: "antigravityRules", rules: [rule] }],
						};
					}
				}
			}
		}
		const adapter = this.o.adapter?.(agent) ?? null;
		let prompt: InteractionPrompt | null = null;
		try {
			prompt = adapter?.classify(req.tool, req.input) ?? null;
		} catch {}
		if (!prompt && !forceConfirm && this.isYolo(root.id)) {
			const inputHash = sha256hex(canonicalJson(req.input));
			this.audit(caller.principal, "approval.yolo_allow", agent.id, {
				tool: req.tool,
				inputHash,
			});
			return { behavior: "allow" };
		}
		// Nobody could answer from the app: let the terminal prompt decide at once.
		if (!this.answerable()) return null;
		const inputHash = sha256hex(canonicalJson(req.input));
		const grant =
			prompt || forceConfirm ? null : sessionGrant(req.suggestions, req.tool);
		const timeoutMs =
			(req.hookTimeoutS
				? approvalDeadlineMs(req.hookTimeoutS, this.timeoutMs)
				: prompt
					? INTERACTION_TIMEOUT_MS
					: this.timeoutMs) - Math.max(0, req.elapsedMs ?? 0);
		// Asked again after a restart with too little time left to answer.
		if (req.elapsedMs && timeoutMs < MIN_LEFT_MS) return null;
		const reqId = this.newId(req.promptId, inputHash);
		if (forceConfirm && guardrailHit)
			this.guardrailHits.set(reqId, guardrailHit);
		const r = await this.open(caller, agent, {
			id: reqId,
			kind: prompt?.kind ?? "permission",
			tool: req.tool,
			input: req.input,
			prompt,
			sessionId: req.sessionId,
			promptId: req.promptId,
			cwd: req.cwd,
			grant,
			source: "hook",
			timeoutMs,
			transcriptPath: req.transcriptPath,
		});
		if (!r) return null;
		if (r.decision === "answer" && r.answer && prompt && adapter)
			return adapter.decide(prompt, req.input, r.answer);
		if (r.decision === "deny")
			return {
				behavior: "deny",
				message: r.note
					? `Denied from the Pulsar app: ${r.note}`
					: "Denied from the Pulsar app",
			};
		if (r.decision === "allow-session" && grant) {
			const recheck = this.checkGuardrails(agent, caller, req);
			if ("deny" in recheck) return recheck.deny;
			const forceConfirm = recheck.hit?.action === "confirm";
			if (agent.harness === "antigravity" && !forceConfirm) {
				const rules = grantRules(grant);
				if (rules?.length) {
					if (this.antigravityGrants.size > 500) {
						const liveIds = new Set(this.o.registry.live().map((a) => a.id));
						for (const id of this.antigravityGrants.keys())
							if (!liveIds.has(id)) this.antigravityGrants.delete(id);
						if (this.antigravityGrants.size > 500)
							this.antigravityGrants.delete(
								this.antigravityGrants.keys().next().value!,
							);
					}
					let set = this.antigravityGrants.get(agent.id);
					if (!set) {
						set = new Set();
						this.antigravityGrants.set(agent.id, set);
					}
					for (const rule of rules) set.add(rule);
				}
			}
			return { behavior: "allow", updatedPermissions: grant };
		}
		return { behavior: "allow" };
	}

	/**
	 * `interaction.ask` from the pi/omp extension: resolves with the app's
	 * answer, or null when the local dialog should decide (it answered
	 * first, the daemon gave up, or nobody could answer from the app).
	 */
	async ask(
		caller: Caller,
		req: InteractionRequest,
		child?: Agent,
		providerReply?: ProviderReply,
	): Promise<InteractionResult | null> {
		const parent = this.caller(caller, "interaction.ask");
		const agent = child ?? parent;
		let guardrailHit: GuardrailHit | null = null;
		if (req.kind === "permission" && !req.readOnly) {
			const guardrail = this.checkGuardrails(agent, caller, {
				tool: req.tool,
				input: req.input,
			});
			if ("deny" in guardrail) {
				const denyResult: InteractionResult = {
					decision: "deny",
					answer: null,
					note:
						guardrail.deny.behavior === "deny"
							? guardrail.deny.message
							: "Blocked by Pulsar guardrail",
				};
				if (providerReply) {
					const ok = await providerReply(denyResult).catch(() => false);
					return ok ? denyResult : null;
				}
				return denyResult;
			}
			guardrailHit = guardrail.hit;
		}
		const forceConfirm = guardrailHit?.action === "confirm";
		if (
			req.kind === "permission" &&
			!req.readOnly &&
			!forceConfirm &&
			this.isYolo(agent.id)
		) {
			const inputHash = sha256hex(canonicalJson(req.input));
			this.audit(caller.principal, "interaction.yolo_allow", agent.id, {
				tool: req.tool,
				ref: req.ref,
				inputHash,
			});
			const result: InteractionResult = {
				decision: "allow-once",
				answer: null,
				note: null,
			};
			if (providerReply) {
				const ok = await providerReply(result).catch(() => false);
				return ok ? result : null;
			}
			return result;
		}
		if (!this.answerable()) return null;
		const reqId = this.extensionId(agent.id, req.ref);
		if (forceConfirm && guardrailHit)
			this.guardrailHits.set(reqId, guardrailHit);
		// The passkey signs this hash: it must cover what the card shows (the
		// question, the plan), not only the (empty) tool input.
		const inputHash = sha256hex(
			canonicalJson(
				req.kind === "permission"
					? req.input
					: { input: req.input, prompt: req.prompt },
			),
		);
		return this.open(caller, agent, {
			id: reqId,
			kind: req.kind,
			tool: req.tool,
			input: req.input,
			prompt: req.kind === "permission" ? null : req.prompt,
			sessionRules: req.kind === "permission" ? req.sessionRules : null,
			source: req.readOnly ? "readonly" : "extension",
			timeoutMs: Math.min(req.timeoutMs ?? MAX_ASK_MS, MAX_ASK_MS),
			inputHash,
			providerReply,
		});
	}

	answeredLocally(caller: Caller, ref: string, child?: Agent): boolean {
		const agent = child ?? this.caller(caller, "interaction.ask");
		return this.finish(
			this.extensionId(agent.id, ref),
			"answered-locally",
			{ answeredBy: "local" },
			null,
		);
	}

	async askInternal(
		agent: Agent,
		tool: string,
		input: Record<string, unknown>,
		opts: { caller?: Caller; timeoutMs?: number } = {},
	): Promise<{ decision: "allow" | "deny"; note?: string }> {
		if (!this.answerable()) {
			return {
				decision: "deny",
				note: "No passkey is registered to confirm agent control actions.",
			};
		}
		const caller: Caller = opts.caller ?? {
			principal: { kind: "agent", agentId: agent.id },
			closed: new AbortController().signal,
			emit: () => {},
		};
		const res = await this.open(caller, agent, {
			id: `internal.${randomUUID()}`,
			kind: "permission",
			tool,
			input,
			source: "internal",
			timeoutMs: Math.min(opts.timeoutMs ?? this.timeoutMs, MAX_ASK_MS),
		});
		return {
			decision: !res || res.decision === "deny" ? "deny" : "allow",
			...defined({ note: res?.note || undefined }),
		};
	}

	/** Presence check card: only the daemon opens one, never a socket op. */
	presenceCard(
		caller: Caller,
		agent: Agent,
		card: {
			title: string;
			message: string;
			input: Record<string, unknown>;
			timeoutMs: number;
		},
	): { id: string; result: Promise<InteractionResult | null> } {
		const prompt: InteractionPrompt = {
			kind: "confirm",
			title: card.title,
			message: card.message,
		};
		const id = `presence.${randomUUID()}`;
		const result = this.open(caller, agent, {
			id,
			kind: "confirm",
			tool: "Pulsar",
			input: card.input,
			prompt,
			source: "presence",
			timeoutMs: card.timeoutMs,
			inputHash: sha256hex(canonicalJson({ input: card.input, prompt })),
		});
		return { id, result };
	}

	endPresence(id: string, confirmed: boolean, method: string): boolean {
		if (this.row(id)?.source !== "presence") return false;
		const answer: InteractionAnswer = { kind: "confirm", confirmed };
		return this.finish(
			id,
			confirmed ? "allowed" : "denied",
			{
				answeredBy: "native",
				decision: "answer",
				answer,
				by: "you",
				signer: {
					credentialId: "",
					device: this.o.registry.machine,
					method,
				},
				on: this.o.registry.machine,
			},
			{ decision: "answer", answer, note: null },
		);
	}

	decidedMethod(id: string): string | null {
		return (this.row(id)?.decided_method as string | null) ?? null;
	}

	cancelPresence(id: string) {
		if (this.row(id)?.source !== "presence") return;
		this.finish(id, "expired", { answeredBy: "cancelled" }, null);
	}

	private caller(caller: Caller, op: string): Agent {
		authorize(caller.principal, "approval.request");
		if (caller.principal.kind !== "agent")
			fail("forbidden", `only a harness asks (${op})`);
		const agent = this.o.registry.get(caller.principal.agentId);
		if (!agent) fail("not_registered", "unknown agent");
		return agent;
	}

	/** Keep pending refs stable; allocate `-N` suffix once an earlier interaction ended. */
	relayRef(agentId: string, ref: string): string {
		const base = ref.replace(/[^\w-]/g, "").slice(0, 56);
		for (let n = 1; ; n++) {
			const candidate = n === 1 ? ref : `${base}-${n}`;
			const id = this.extensionId(agentId, candidate);
			if (this.waiting.has(id)) return candidate;
			const row = this.row(id);
			if (!row || row.state === "pending") return candidate;
		}
	}

	private extensionId(agentId: string, ref: string): string {
		return `${agentId}.x.${ref.replace(/[^\w-]/g, "").slice(0, 64)}`;
	}

	private open(
		caller: Caller,
		agent: Agent,
		rec: {
			id: string;
			kind: InteractionKind;
			tool: string;
			input: Record<string, unknown>;
			prompt?: InteractionPrompt | null;
			sessionId?: string | null;
			promptId?: string | null;
			cwd?: string | null;
			grant?: unknown[] | null;
			sessionRules?: string[] | null;
			source: "hook" | "extension" | "readonly" | "presence" | "internal";
			timeoutMs: number;
			transcriptPath?: string | null;
			inputHash?: string;
			providerReply?: ProviderReply;
		},
	): Promise<InteractionResult | null> {
		const now = this.now();
		const inputHash = rec.inputHash ?? sha256hex(canonicalJson(rec.input));
		const id = rec.id;
		if (this.waiting.has(id) || this.row(id))
			fail("bad_request", "this interaction was already asked");
		const expiresAt = now + rec.timeoutMs;
		const grantJson = rec.grant
			? JSON.stringify(rec.grant)
			: rec.sessionRules?.length
				? JSON.stringify({ labels: rec.sessionRules })
				: null;
		this.o.store.run(
			`INSERT INTO approvals (id, agent_id, tool, input, input_hash, state, created_at, expires_at,
			   harness, session_id, prompt_id, cwd, branch, session_grant, kind, prompt, source, conversation_key)
			 VALUES (?, ?, ?, ?, ?, 'pending', ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
			id,
			agent.id,
			rec.tool,
			JSON.stringify(rec.input),
			inputHash,
			now,
			expiresAt,
			agent.harness,
			rec.sessionId ?? agent.sessionId,
			rec.promptId ?? null,
			rec.cwd ?? agent.cwd,
			agent.branch,
			grantJson,
			rec.kind,
			rec.prompt ? JSON.stringify(rec.prompt) : null,
			rec.source,
			archiveAddress(agent),
		);
		this.audit(
			caller.principal,
			`${rec.source === "hook" ? "approval" : rec.source === "presence" ? "presence" : rec.source === "internal" ? "internal" : "interaction"}.request`,
			id,
			{
				tool: rec.tool,
				kind: rec.kind,
				inputHash,
				...defined({ readOnly: rec.source === "readonly" || undefined }),
			},
		);
		return new Promise<InteractionResult | null>((resolve) => {
			const timer = setTimeout(
				() => this.finish(id, "expired", { answeredBy: "timeout" }, null),
				rec.timeoutMs,
			);
			timer.unref();
			const onClose = () => {
				if (caller.closed.reason === NATIVE_PROMPT_CLOSED)
					return this.finish(
						id,
						"answered-locally",
						{ answeredBy: "local" },
						null,
					);
				return this.finish(
					id,
					"expired",
					{
						answeredBy:
							rec.source === "presence" ? "cancelled" : "disconnected",
					},
					null,
				);
			};
			caller.closed.addEventListener("abort", onClose, { once: true });
			let check: LocalAnswerCheck | null = null;
			if (rec.source === "hook")
				try {
					check =
						this.o.probe?.(agent, {
							tool: rec.tool,
							promptId: rec.promptId ?? null,
							input: rec.input,
							createdAt: now,
							transcriptPath: rec.transcriptPath ?? null,
						}) ?? null;
				} catch {}
			const hook =
				rec.source === "hook"
					? {
							agentId: agent.id,
							promptId: rec.promptId ?? null,
							tool: rec.tool,
							inputHash,
							overlap: false,
						}
					: undefined;
			if (hook)
				for (const other of this.waiting.values()) {
					if (other.hook?.agentId !== hook.agentId) continue;
					// A session-wide status transition cannot identify either dialog.
					hook.overlap = other.hook.overlap = true;
					if (
						other.hook.promptId === hook.promptId &&
						other.hook.tool === hook.tool &&
						other.hook.inputHash === hook.inputHash
					) {
						// Claude omits tool_use_id on PermissionRequest. Identical calls in
						// the same turn cannot be distinguished by their transcript results.
						other.check = null;
						check = null;
					}
				}
			this.waiting.set(id, {
				providerReply: rec.providerReply,
				resolve,
				timer,
				check,
				hook,
				off: () => caller.closed.removeEventListener("abort", onClose),
			});
			this.ensurePolling();
			this.refreshNeeds(agent.id);
			this.emit(id);
			if (caller.closed.aborted) onClose();
		});
	}

	private newId(promptId: string | null, inputHash: string): string {
		const base = promptId
			? `${promptId}.${inputHash.slice(0, 8)}`
			: randomUUID();
		const exists = (id: string) =>
			this.o.store.one("SELECT 1 FROM approvals WHERE id = ?", id);
		if (!exists(base)) return base;
		for (let n = 2; ; n++) {
			const id = `${base}.${n}`;
			if (!exists(id)) return id;
		}
	}

	private ensurePolling() {
		if (this.poll || this.waiting.size === 0) return;
		this.poll = setInterval(() => void this.checkLocal(), this.pollMs);
		this.poll.unref();
	}

	async checkLocal() {
		if (this.checking) return;
		this.checking = true;
		try {
			for (const [id, w] of [...this.waiting]) {
				let answered = false;
				try {
					const check = w.check,
						overlap = w.hook?.overlap;
					answered =
						!!(await check?.(!overlap)) &&
						w.check === check &&
						w.hook?.overlap === overlap;
				} catch {}
				if (answered && this.waiting.has(id))
					this.finish(id, "answered-locally", { answeredBy: "local" }, null);
			}
		} finally {
			this.checking = false;
		}
		if (this.waiting.size === 0 && this.poll) {
			clearInterval(this.poll);
			this.poll = null;
		}
	}

	private finish(
		id: string,
		state: Exclude<ApprovalState, "pending">,
		f: {
			answeredBy: string;
			decision?: ApprovalDecision;
			note?: string | null;
			answer?: InteractionAnswer | null;
			by?: string;
			signer?: Signer;
			on?: string | null;
		},
		result: InteractionResult | null,
	): boolean {
		const r = this.o.store.run(
			`UPDATE approvals SET state = ?, answered_by = ?, decision = ?, note = ?, answer = ?, decided_by = ?,
			   decided_device = ?, decided_method = ?, decided_on = ?, decided_at = ?
			 WHERE id = ? AND state = 'pending'`,
			state,
			f.answeredBy,
			f.decision ?? null,
			f.note ?? null,
			f.answer ? JSON.stringify(f.answer) : null,
			f.by ?? null,
			f.signer?.device ?? null,
			f.signer?.method ?? null,
			f.on ?? null,
			this.now(),
			id,
		);
		const w = this.waiting.get(id);
		this.waiting.delete(id);
		this.guardrailHits.delete(id);
		if (w) {
			clearTimeout(w.timer);
			w.off();
			w.resolve(result);
		}
		if (Number(r.changes) === 0) return false;
		const row = this.row(id);
		if (row) {
			this.refreshNeeds(String(row.agent_id));
			if (f.answeredBy !== "app")
				this.o.store.audit({
					at: this.now(),
					principal: `agent:${row.agent_id}`,
					op: `approval.${state}`,
					target: id,
					detail: JSON.stringify({ answeredBy: f.answeredBy }),
					ok: true,
				});
		}
		this.emit(id);
		return true;
	}

	private refreshNeeds(agentId: string) {
		const next = this.pendingFor(agentId)[0];
		const current = this.o.registry.needsYou(agentId);
		if (!next) {
			if (current?.reason === "approval")
				this.o.registry.setNeedsYou(agentId, null);
			return;
		}
		const detail = needsDetail(
			next.kind ?? "permission",
			next.tool,
			next.prompt ?? null,
		);
		if (current?.reason === "approval" && current.detail === detail) return;
		this.o.registry.setNeedsYou(agentId, { reason: "approval", detail });
	}

	private emit(id: string) {
		const approval = this.get(id);
		if (approval) this.o.events.emit("approval", { approval });
	}

	private row(id: string): Row | null {
		return this.o.store.one("SELECT * FROM approvals WHERE id = ?", id) ?? null;
	}

	private toWire(r: Row): Approval {
		const input = safeJsonParse<Record<string, unknown>>(r.input) ?? {};
		const grant = safeJsonParse(r.session_grant);
		const kind = (r.kind as InteractionKind | null) ?? "permission";
		let prompt: InteractionPrompt | null = null;
		try {
			const raw = safeJsonParse(r.prompt);
			if (raw) prompt = cleanPrompt(raw);
		} catch {}
		const answer = safeJsonParse<InteractionAnswer>(r.answer);
		const state = r.state as ApprovalState;
		const agent = this.o.registry.get(String(r.agent_id));
		const machine = agent?.machine ?? this.o.registry.machine;
		const a: Approval = {
			requestId: String(r.id),
			kind,
			...defined({
				readOnly: r.source === "readonly" ? (true as const) : undefined,
				prompt: prompt ?? undefined,
				answer: answer ?? undefined,
				guardrail: this.guardrailHits.get(String(r.id)),
			}),
			agentId: String(r.agent_id),
			machine,
			tool: String(r.tool),
			input,
			inputHash: String(r.input_hash),
			cwd: (r.cwd as string | null) ?? null,
			branch: (r.branch as string | null) ?? null,
			createdAt: Number(r.created_at),
			expiresAt: Number(r.expires_at),
			state,
			sessionRules: storedRules(grant),
		};
		const at = Number(r.decided_at ?? 0);
		if (state === "awaiting-provider") {
			a.outcome = "Answer submitted. Waiting for provider confirmation.";
		} else if (state === "provider-unconfirmed") {
			a.outcome =
				"Provider did not confirm your answer. Check the current prompt.";
		} else if (state === "allowed" || state === "denied") {
			const d = r.decision as ApprovalDecision;
			const who = (r.decided_by as string | null) || "you";
			const { method, device } = decidedHow(r);
			const what =
				d === "answer" && answer
					? answerLabel(answer, prompt)
					: (LABEL[d] ?? "Decided");
			a.outcome = `${what} by ${who}${method}${device} · ${hhmm(at)}`;
		} else if (state === "answered-locally")
			a.outcome = `Answered on ${machine} · ${hhmm(at)}`;
		else if (state === "expired") {
			a.outcome =
				r.answered_by === "disconnected"
					? `Connection closed. No decision confirmed · ${hhmm(at)}`
					: r.source === "presence" || r.source === "internal"
						? r.answered_by === "timeout"
							? "Expired: nobody confirmed in time"
							: `Closed: the request ended · ${hhmm(at)}`
						: r.answered_by === "stopped" || r.answered_by === "restart"
							? `Closed: Pulsar restarted · ${hhmm(at)}`
							: kind === "permission"
								? "Expired: the agent's own prompt decides"
								: "Expired: answer on the agent's own screen";
		}
		return a;
	}

	get(id: string): Approval | null {
		const r = this.row(id);
		if (r) return this.toWire(r);
		if (isAddress(id) && this.remote) return this.remote.approval(id);
		return null;
	}

	recentFor(
		agentId: string,
		recentMs: number,
		conversation?: Agent,
	): Approval[] {
		const since = this.now() - recentMs;
		return this.o.store
			.all(
				`SELECT id FROM approvals WHERE agent_id = ? AND (state = 'pending' OR decided_at >= ?) AND (? = 0 OR (conversation_key = ? AND source != 'presence'))
				 ORDER BY created_at, rowid`,
				agentId,
				since,
				Number(!!conversation),
				conversation ? archiveAddress(conversation) : null,
			)
			.flatMap((r) => {
				const a = this.get(String(r.id));
				return a ? [a] : [];
			});
	}

	expiredBefore(agent: Agent, since: number): Approval | null {
		const ids = [
			agent.id,
			...(agent.pid
				? this.o.registry
						.live()
						.filter((a) => a.pid === agent.pid && a.id !== agent.id)
						.map((a) => a.id)
				: []),
		].slice(0, 20);
		const r = this.o.store.one(
			`SELECT * FROM approvals WHERE source = 'hook'
			   AND (agent_id IN (${ids.map(() => "?").join(", ")}) OR (? IS NOT NULL AND session_id = ?))
			 ORDER BY created_at DESC, rowid DESC LIMIT 1`,
			...ids,
			agent.sessionId,
			agent.sessionId,
		);
		if (r?.state !== "expired" || r.answered_by !== "timeout") return null;
		const gap = since - Number(r.decided_at ?? 0);
		return gap >= -5_000 && gap <= TERMINAL_GAP_MS ? this.toWire(r) : null;
	}

	oldHookSessions(): { name: string; pid: number | null }[] {
		const out: { name: string; pid: number | null }[] = [];
		for (const [session, agentId] of this.oldHooks) {
			const live = this.o.registry
				.live()
				.find((a) => a.sessionId === session || a.id === agentId);
			if (!live) this.oldHooks.delete(session);
			else out.push({ name: live.name, pid: live.pid ?? null });
		}
		return out;
	}

	current(agentId: string): Approval | null {
		return this.pendingFor(agentId)[0] ?? null;
	}

	pendingFor(agentId: string): Approval[] {
		if (isAddress(agentId)) return this.remote?.pendingFor(agentId) ?? [];
		return this.o.store
			.all(
				"SELECT * FROM approvals WHERE agent_id = ? AND state = 'pending' ORDER BY created_at, rowid",
				agentId,
			)
			.map((r) => this.toWire(r));
	}

	binding(
		a: Approval,
		decision: ApprovalDecision,
		note: string | null = null,
		answer: InteractionAnswer | null = null,
	): ApprovalBinding {
		return {
			requestId: a.requestId,
			inputHash: a.inputHash,
			agentId: a.agentId,
			decision,
			grantHash:
				decision === "allow-session" && a.sessionRules
					? sha256hex(canonicalJson(a.sessionRules))
					: "",
			noteHash:
				decision === "answer" && answer
					? answerHash(answer)
					: decision === "deny" && note
						? sha256hex(note)
						: "",
			expiresAt: a.expiresAt,
		};
	}

	private pendingOrThrow(id: string, decision: ApprovalDecision): Approval {
		const a = this.get(id);
		if (!a) fail("not_found", "no such approval");
		if (a.state !== "pending")
			fail("decided", a.outcome ?? "already decided", { approval: a });
		if (a.readOnly)
			fail(
				"bad_request",
				`answer this on ${a.machine}'s screen: ${a.tool} can't be answered from the app`,
			);
		const permission = (a.kind ?? "permission") === "permission";
		if (permission === (decision === "answer"))
			fail(
				"bad_request",
				permission
					? "a permission prompt takes allow-once, allow-session or deny"
					: `this ${a.kind} takes decision "answer" with an answer`,
			);
		if (decision === "allow-session" && !a.sessionRules)
			fail(
				"bad_request",
				"this prompt can't be allowed for the session; allow once instead",
			);
		return a;
	}

	async options(
		p: Principal,
		rp: RelyingParty,
		id: string,
		decision: ApprovalDecision,
		opts: {
			note?: string | null;
			answer?: unknown;
			requester?: string;
		} = {},
	) {
		authorize(p, "approve");
		const login = (p as { login: string }).login;
		const note = cleanNote(opts.note);
		const remote = isAddress(id) && !this.row(id) ? this.remote : null;
		const a = this.pendingOrThrow(id, decision);
		const answer = this.answerFor(a, decision, opts.answer);
		if (remote) return remote.options(p, id, decision, note, answer);
		if (!this.o.passkeys.has(login, rp)) return { register: true as const };
		return {
			options: await this.o.passkeys.assertionOptions(
				login,
				rp,
				this.binding(a, decision, note, answer),
				opts.requester ?? requesterOf(p),
			),
		};
	}

	private answerFor(
		a: Approval,
		decision: ApprovalDecision,
		raw: unknown,
	): InteractionAnswer | null {
		if (decision !== "answer") return null;
		if (!a.prompt) fail("bad_request", "this prompt can't take an answer");
		return cleanAnswer(raw, a.prompt);
	}

	async verifyDecision(
		login: string,
		rp: RelyingParty,
		id: string,
		decision: ApprovalDecision,
		assertion: unknown,
		note: string | null = null,
		rawAnswer: unknown = undefined,
	): Promise<Signer> {
		const a = this.pendingOrThrow(id, decision);
		const answer = this.answerFor(a, decision, rawAnswer);
		return this.o.passkeys.verifyAssertion(
			login,
			rp,
			this.binding(a, decision, cleanNote(note), answer),
			assertion,
		);
	}

	/** Session-backed decision: input hash (and session rules) must match what the card showed. */
	private verifySessionDecision(
		id: string,
		body: {
			decision: ApprovalDecision;
			session?: UserSessionInfo | null;
			inputHash?: unknown;
			sessionRules?: unknown;
		},
	): Signer {
		const s = body.session;
		if (!s)
			fail(
				"session_required",
				"answering needs a passkey session or a passkey signature",
			);
		const a = this.pendingOrThrow(id, body.decision);
		if (typeof body.inputHash !== "string" || body.inputHash !== a.inputHash)
			fail(
				"bad_assertion",
				"the prompt's input differs from the card that was answered",
			);
		if (
			body.decision === "allow-session" &&
			canonicalJson(body.sessionRules ?? null) !==
				canonicalJson(a.sessionRules ?? null)
		)
			fail("bad_assertion", "the rules differ from the ones the card listed");
		return {
			credentialId: `session:${s.id}`,
			device: s.device,
			method: "passkey session",
		};
	}

	async decide(
		p: Principal,
		rp: RelyingParty,
		id: string,
		body: {
			decision: ApprovalDecision;
			note?: string;
			answer?: unknown;
			assertion?: unknown;
			session?: UserSessionInfo | null;
			inputHash?: unknown;
			sessionRules?: unknown;
		},
	): Promise<DecideResponse> {
		try {
			authorize(p, "approve");
		} catch (e) {
			this.audit(p, "approval.decide", id, { refused: "principal" }, false);
			throw e;
		}
		const login = (p as { login: string }).login;
		const before = this.get(id);
		if (!before) fail("not_found", "no such approval");
		if (before.state !== "pending") return { won: false, approval: before };
		const remote = isAddress(id) && !this.row(id) ? this.remote : null;
		const note = cleanNote(body.note);
		if (remote) {
			if (body.assertion === undefined)
				fail(
					"bad_assertion",
					"a prompt on another machine needs that machine's passkey signature",
				);
			const a = this.pendingOrThrow(id, body.decision);
			const answer = this.answerFor(a, body.decision, body.answer);
			const r = await remote.decide(
				p,
				id,
				body.decision,
				note,
				body.assertion,
				answer,
			);
			this.audit(p, "approval.forward", id, {
				decision: body.decision,
				won: r.won,
			});
			return r;
		}
		let signer: Signer;
		try {
			signer =
				body.assertion === undefined
					? this.verifySessionDecision(id, body)
					: await this.verifyDecision(
							login,
							rp,
							id,
							body.decision,
							body.assertion,
							note,
							body.answer,
						);
		} catch (e) {
			if (e instanceof RpcError && e.code === "decided")
				return { won: false, approval: this.get(id)! };
			this.audit(
				p,
				"approval.decide",
				id,
				{ decision: body.decision, error: (e as Error).message },
				false,
			);
			throw e;
		}
		const answer =
			body.decision === "answer" && before.prompt
				? cleanAnswer(body.answer, before.prompt)
				: null;
		return this.settle(p, login, id, body.decision, note, answer, signer);
	}

	private providerFinished(
		id: string,
		state: "allowed" | "denied" | "provider-unconfirmed",
	) {
		if (!this.providerReplies.delete(id) && this.stopping) return;
		if (
			this.o.store.changes(
				"UPDATE approvals SET state = ?, decided_at = ? WHERE id = ? AND state = 'awaiting-provider'",
				state,
				this.now(),
				id,
			)
		)
			this.emit(id);
	}

	/** Ends a pending prompt with a verified app decision (first answer wins). */
	private settle(
		p: Principal,
		login: string,
		id: string,
		decision: ApprovalDecision,
		note: string | null,
		answer: InteractionAnswer | null,
		signer: Signer,
	): DecideResponse {
		const prompt = this.get(id)?.prompt ?? null;
		const allowed =
			decision === "answer"
				? answer !== null && answerApproves(answer, prompt)
				: decision !== "deny";
		// Shown as the device that proved (the request's tailnet node), not the
		// passkey's label: a synced passkey keeps its registering device's name.
		const human = p.kind === "human" ? p : null;
		const on = human ? proverLabel(human) : null;
		const method =
			signer.method === "passkey session"
				? signer.method
				: proverMethod(human?.os);
		const providerReply = this.waiting.get(id)?.providerReply;
		const decided = allowed ? "allowed" : "denied";
		const result = { decision, answer, note };
		const won = this.finish(
			id,
			providerReply ? "awaiting-provider" : decided,
			{
				answeredBy: "app",
				decision,
				note,
				// Stored and shown without secret fields; the agent gets the real one.
				answer: answer ? redactAnswer(answer, prompt) : null,
				// The operator's name from Tailscale, shown in the outcome.
				by: operatorName(human?.name ?? null, login),
				signer: { ...signer, method },
				on,
			},
			result,
		);
		if (won && providerReply) {
			this.providerReplies.add(id);
			void Promise.resolve()
				.then(() => !this.stopping && providerReply(result))
				.then(
					(ok) =>
						this.providerFinished(id, ok ? decided : "provider-unconfirmed"),
					() => this.providerFinished(id, "provider-unconfirmed"),
				);
		}
		this.audit(p, "approval.decide", id, {
			decision,
			won,
			...defined({ answerHash: answer ? answerHash(answer) : undefined }),
			device: signer.device,
			on,
			credential: signer.credentialId,
		});
		return { won, approval: this.get(id)! };
	}
}

/**
 * How a decided row shows its method and device: " · Touch ID", " on Mac
 * (workstation)". `decided_on` is the device that proved. App rows from
 * before it stored the passkey's label in `decided_device` (wrong for a
 * synced passkey) and a method guessed from that label: they show neither,
 * except "passkey session", which was always right.
 */
export function decidedHow(r: Record<string, unknown>): {
	method: string;
	device: string;
} {
	const on = r.decided_on as string | null | undefined;
	const legacyApp = !on && r.answered_by === "app";
	const m = r.decided_method as string | null | undefined;
	const shownMethod = legacyApp && m && m !== "passkey session" ? "passkey" : m;
	const d = legacyApp ? null : (on ?? (r.decided_device as string | null));
	return {
		method: shownMethod ? ` · ${shownMethod}` : "",
		device: d ? ` on ${d}` : "",
	};
}

/** The rules a stored session grant shows: Claude's rules, or an extension's labels. */
function storedRules(grant: unknown): string[] | null {
	if (Array.isArray(grant)) return grantRules(grant);
	const labels = (grant as { labels?: unknown } | null)?.labels;
	return Array.isArray(labels) ? labels.map(String) : null;
}

/** A deny note as it is signed and delivered: at most 2000 characters, none when empty. */
function cleanNote(note: string | null | undefined): string | null {
	return note?.slice(0, 2000) || null;
}
