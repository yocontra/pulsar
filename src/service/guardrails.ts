import { randomUUID } from "node:crypto";
import type {
	CommandRule,
	CommandRuleAction,
	CommandRuleMatch,
	GuardrailHit,
	ServerEvents,
} from "../http/wire.ts";
import { RpcError } from "../rpc.ts";
import type { Store } from "../store.ts";

/**
 * User-defined command deny/confirm/allow guardrails stored in SQLite (`command_rules`).
 * Evaluates shell tool invocations in priority order: deny -> confirm -> allow.
 */

const SHELL_TOOLS = new Set([
	"bash",
	"sh",
	"zsh",
	"shell",
	"terminal",
	"exec",
	"run_command",
	"execute_command",
]);

const MAX_PATTERN_LEN = 512;

export interface CommandRuleInput {
	id?: string;
	pattern: string;
	match?: CommandRuleMatch;
	action: CommandRuleAction;
	reason?: string | null;
	enabled?: boolean;
}

/** Extract shell command text from a harness tool approval payload, or null. */
function directCommandText(
	tool: string,
	input: Record<string, unknown>,
): string | null {
	const name = tool.trim().toLowerCase();
	const raw =
		typeof input.command === "string"
			? input.command
			: typeof input.CommandLine === "string"
				? input.CommandLine
				: typeof input.cmd === "string"
					? input.cmd
					: typeof input.script === "string"
						? input.script
						: null;
	if (!raw) return null;
	if (
		SHELL_TOOLS.has(name) ||
		typeof input.command === "string" ||
		typeof input.CommandLine === "string"
	) {
		const trimmed = raw.trim();
		return trimmed || null;
	}
	return null;
}

export function extractCommandText(
	tool: string,
	input: Record<string, unknown>,
): string | null {
	const direct = directCommandText(tool, input);
	if (direct) return direct;
	const nested = input.arguments;
	if (nested && typeof nested === "object" && !Array.isArray(nested))
		return directCommandText(tool, nested as Record<string, unknown>);
	return null;
}

function validateRuleInput(input: CommandRuleInput, now: number): CommandRule {
	const pattern = String(input.pattern ?? "").trim();
	if (!pattern) {
		throw new RpcError("bad_request", "Guardrail pattern cannot be empty.");
	}
	if (pattern.length > MAX_PATTERN_LEN) {
		throw new RpcError(
			"bad_request",
			`Guardrail pattern exceeds ${MAX_PATTERN_LEN} characters.`,
		);
	}
	const rawMatch = input.match ?? "prefix";
	if (
		rawMatch !== "prefix" &&
		rawMatch !== "contains" &&
		rawMatch !== "regex"
	) {
		throw new RpcError(
			"bad_request",
			`Invalid guardrail match "${String(input.match)}": use prefix, contains, or regex.`,
		);
	}
	const match: CommandRuleMatch = rawMatch;
	if (match === "regex") {
		try {
			new RegExp(pattern, "i");
		} catch (e) {
			throw new RpcError(
				"bad_request",
				`Invalid guardrail regex "${pattern}": ${(e as Error).message}`,
			);
		}
	}
	const rawAction = input.action;
	if (
		rawAction !== "deny" &&
		rawAction !== "confirm" &&
		rawAction !== "allow"
	) {
		throw new RpcError(
			"bad_request",
			`Invalid guardrail action "${String(input.action)}": use deny, confirm, or allow.`,
		);
	}
	const action: CommandRuleAction = rawAction;
	return {
		id: input.id?.trim() || `gr_${randomUUID().slice(0, 8)}`,
		pattern,
		match,
		action,
		reason: input.reason?.trim().slice(0, 500) || null,
		enabled: input.enabled ?? true,
		createdAt: now,
		updatedAt: now,
	};
}

const REGEX_CACHE = new Map<string, RegExp | null>();

function cachedRegex(pattern: string): RegExp | null {
	let re = REGEX_CACHE.get(pattern);
	if (re !== undefined) return re;
	try {
		re = new RegExp(pattern, "i");
	} catch {
		re = null;
	}
	if (REGEX_CACHE.size >= 512) {
		const first = REGEX_CACHE.keys().next().value;
		if (first !== undefined) REGEX_CACHE.delete(first);
	}
	REGEX_CACHE.set(pattern, re);
	return re;
}

function matchesRule(rule: CommandRule, command: string): boolean {
	const cmd = command.trim();
	const pat = rule.pattern.trim();
	if (!cmd || !pat) return false;
	if (rule.match === "contains") {
		return cmd.toLowerCase().includes(pat.toLowerCase());
	}
	if (rule.match === "regex") {
		return cachedRegex(pat)?.test(cmd) ?? false;
	}
	// prefix: exact command, prefix ending with path/flag sep, or followed by whitespace.
	const lcCmd = cmd.toLowerCase();
	const lcPat = pat.toLowerCase();
	if (lcCmd === lcPat) return true;
	if (lcPat.endsWith("/") || lcPat.endsWith("=") || lcPat.endsWith(":")) {
		return lcCmd.startsWith(lcPat);
	}
	return (
		lcCmd.startsWith(`${lcPat} `) ||
		lcCmd.startsWith(`${lcPat}\t`) ||
		lcCmd.startsWith(`${lcPat}\n`)
	);
}

export class GuardrailsService {
	private readonly store: Store;
	private readonly now: () => number;
	private readonly onEvent?: (ev: ServerEvents["guardrails"]) => void;

	constructor(opts: {
		store: Store;
		now?: () => number;
		onEvent?: (ev: ServerEvents["guardrails"]) => void;
	}) {
		this.store = opts.store;
		this.now = opts.now ?? Date.now;
		this.onEvent = opts.onEvent;
	}

	list(): CommandRule[] {
		return this.store.listCommandRules();
	}

	saveAll(inputs: CommandRuleInput[]): CommandRule[] {
		const ts = this.now();
		const existing = new Map(
			this.store.listCommandRules().map((r) => [r.id, r]),
		);
		const normalized = inputs.map((item) => {
			const next = validateRuleInput(item, ts);
			const prev = item.id ? existing.get(item.id) : undefined;
			if (prev) next.createdAt = prev.createdAt;
			return next;
		});
		const saved = this.store.replaceCommandRules(normalized);
		this.onEvent?.({ action: "updated" });
		return saved;
	}

	add(input: CommandRuleInput): CommandRule {
		const ts = this.now();
		const rule = validateRuleInput(input, ts);
		const existing = input.id
			? this.store.listCommandRules().find((r) => r.id === input.id)
			: undefined;
		if (existing) rule.createdAt = existing.createdAt;
		const saved = this.store.upsertCommandRule(rule);
		this.onEvent?.({ action: "updated" });
		return saved;
	}

	remove(id: string): boolean {
		const removed = this.store.deleteCommandRule(id);
		if (removed) this.onEvent?.({ action: "updated" });
		return removed;
	}

	/**
	 * Evaluates enabled rules with strict priority:
	 * 1) deny rules always win
	 * 2) confirm rules require explicit single-use confirmation
	 * 3) allow rules match explicitly permitted prefixes/patterns
	 */
	evaluate(command: string): GuardrailHit | null {
		const trimmed = command.trim();
		if (!trimmed) return null;
		const rules = this.store.listCommandRules().filter((r) => r.enabled);
		for (const phase of ["deny", "confirm", "allow"] as const) {
			for (const r of rules) {
				if (r.action !== phase) continue;
				if (matchesRule(r, trimmed)) {
					return {
						ruleId: r.id,
						pattern: r.pattern,
						action: r.action,
						reason: r.reason,
					};
				}
			}
		}
		return null;
	}
}
