import type {
	CommandRule,
	CommandRuleAction,
	CommandRuleMatch,
} from "../api/types.ts";
import { confirmAction } from "../lib/confirm.ts";

// The save sends the whole list. `null` means "not loaded": a change made
// then would replace the saved rules with only the new one, so there is none.

export type RuleChange =
	| { type: "add"; rule: CommandRule }
	| { type: "toggle"; id: string }
	| { type: "delete"; id: string };

/** The list to save, or `null` when the saved rules are not loaded. */
export function changedRules(
	rules: CommandRule[] | null,
	change: RuleChange,
): CommandRule[] | null {
	if (rules === null) return null;
	if (change.type === "add") return [...rules, change.rule];
	if (change.type === "delete") return rules.filter((r) => r.id !== change.id);
	return rules.map((r) =>
		r.id === change.id ? { ...r, enabled: !r.enabled } : r,
	);
}

export const MATCH_OPTIONS: { value: CommandRuleMatch; label: string }[] = [
	{ value: "prefix", label: "Starts with" },
	{ value: "contains", label: "Contains" },
	{ value: "regex", label: "Matches pattern" },
];

export const ACTION_OPTIONS: { value: CommandRuleAction; label: string }[] = [
	{ value: "confirm", label: "Ask for my passkey" },
	{ value: "deny", label: "Block" },
	{ value: "allow", label: "Allow" },
];

const MATCH_TEXT: Record<CommandRuleMatch, string> = {
	prefix: "a command that starts with this",
	contains: "a command that contains this",
	regex: "a command that matches this pattern",
};

const ACTION_TEXT: Record<CommandRuleAction, string> = {
	confirm: "Asks for your passkey before",
	deny: "Blocks",
	allow: "Allows",
};

/** "Blocks a command that starts with this", in place of the stored values. */
export const ruleText = (r: Pick<CommandRule, "action" | "match">) =>
	`${ACTION_TEXT[r.action] ?? "Checks"} ${MATCH_TEXT[r.match] ?? "a command like this"}`;

const ACTION_WORD: Record<CommandRuleAction, string> = {
	confirm: "Asks first",
	deny: "Blocks",
	allow: "Allows",
};

/** One or two words for a list row: "Blocks", "Asks first", "Paused". */
export const ruleWord = (r: Pick<CommandRule, "action" | "enabled">) =>
	r.enabled ? (ACTION_WORD[r.action] ?? "On") : "Paused";

export const confirmDeleteRule = (rule: CommandRule) =>
	confirmAction({
		title: `Delete the guardrail for “${rule.pattern}”?`,
		body: "Agents can then run this command with no check from this rule.",
		confirmLabel: "Delete guardrail",
		destructive: true,
	});

export function newRule(
	fields: {
		pattern: string;
		match: CommandRuleMatch;
		action: CommandRuleAction;
		reason: string;
	},
	now = Date.now(),
): CommandRule {
	return {
		id: `gr_${Math.random().toString(16).slice(2, 10)}`,
		pattern: fields.pattern.trim(),
		match: fields.match,
		action: fields.action,
		reason: fields.reason.trim() || null,
		enabled: true,
		createdAt: now,
		updatedAt: now,
	};
}
