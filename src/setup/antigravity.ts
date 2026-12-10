import { homedir } from "node:os";
import { dirname, join } from "node:path";
import {
	ANTIGRAVITY_APPROVAL_HOOK_GROUP,
	ANTIGRAVITY_APPROVAL_HOOK_MARKER,
	ANTIGRAVITY_APPROVAL_HOOK_TIMEOUT_S,
	ANTIGRAVITY_HOOK_TIMEOUT_SECONDS,
	antigravityApprovalHookCommand,
	antigravityHookCommand,
	antigravityHookPath,
	ANTIGRAVITY_HOOK_EVENTS as EVENTS,
	ANTIGRAVITY_HOOK_GROUP as GROUP,
	ANTIGRAVITY_HOOK_MARKER as MARKER,
} from "../harnesses/antigravity-hook-config.ts";
import type { HarnessDriver } from "../harnesses/types.ts";
import {
	type Action,
	jsonArrayItemsAction,
	namedHookIsCurrent,
	namedToolHookIsCurrent,
	ownedTextAction,
	skillFor,
	type Undo,
	updateNamedHook,
	updateNamedToolHook,
} from "./actions.ts";
import { getPath, readJsonc } from "./files.ts";

function antigravityApprovalHookSpec(ctx: { node: string; cli: string }) {
	return {
		type: "command" as const,
		command: antigravityApprovalHookCommand(
			ctx.node,
			ctx.cli,
			ANTIGRAVITY_APPROVAL_HOOK_TIMEOUT_S,
		),
		timeout: ANTIGRAVITY_APPROVAL_HOOK_TIMEOUT_S,
	};
}

export const antigravityApprovalHookUndo = (
	file = antigravityHookPath(),
): Undo => ({
	type: "hook",
	file,
	group: ANTIGRAVITY_APPROVAL_HOOK_GROUP,
	event: "PreToolUse",
	matcher: "*",
	marker: ANTIGRAVITY_APPROVAL_HOOK_MARKER,
});

export function installAntigravityApprovalHook(
	ctx: { node: string; cli: string },
	file = antigravityHookPath(),
): Undo {
	updateNamedToolHook(
		file,
		ANTIGRAVITY_APPROVAL_HOOK_GROUP,
		"PreToolUse",
		"*",
		ANTIGRAVITY_APPROVAL_HOOK_MARKER,
		antigravityApprovalHookSpec(ctx),
	);
	return antigravityApprovalHookUndo(file);
}

export function antigravityApprovalHookIsCurrent(
	ctx: { node: string; cli: string },
	file = antigravityHookPath(),
): boolean {
	try {
		return namedToolHookIsCurrent(
			file,
			ANTIGRAVITY_APPROVAL_HOOK_GROUP,
			"PreToolUse",
			"*",
			ANTIGRAVITY_APPROVAL_HOOK_MARKER,
			antigravityApprovalHookSpec(ctx),
		);
	} catch {
		return false;
	}
}

export function installedAntigravityApprovalHook(
	file = antigravityHookPath(),
): string | null {
	const groups = getPath(readJsonc(file), [
		ANTIGRAVITY_APPROVAL_HOOK_GROUP,
		"PreToolUse",
	]);
	if (!Array.isArray(groups)) return null;
	for (const g of groups as { hooks?: { command?: unknown }[] }[]) {
		for (const h of g?.hooks ?? []) {
			if (
				typeof h?.command === "string" &&
				h.command.includes(ANTIGRAVITY_APPROVAL_HOOK_MARKER)
			)
				return h.command;
		}
	}
	return null;
}

export function installedAntigravityApprovalHookTimeout(
	file = antigravityHookPath(),
): number | null {
	const groups = getPath(readJsonc(file), [
		ANTIGRAVITY_APPROVAL_HOOK_GROUP,
		"PreToolUse",
	]);
	if (!Array.isArray(groups)) return null;
	for (const g of groups as {
		hooks?: { command?: unknown; timeout?: unknown }[];
	}[]) {
		for (const h of g?.hooks ?? []) {
			if (
				typeof h?.command === "string" &&
				h.command.includes(ANTIGRAVITY_APPROVAL_HOOK_MARKER)
			)
				return typeof h.timeout === "number" ? h.timeout : 30;
		}
	}
	return null;
}

export function removeAntigravityApprovalHook(
	file = antigravityHookPath(),
): boolean {
	if (!installedAntigravityApprovalHook(file)) return false;
	updateNamedToolHook(
		file,
		ANTIGRAVITY_APPROVAL_HOOK_GROUP,
		"PreToolUse",
		"*",
		ANTIGRAVITY_APPROVAL_HOOK_MARKER,
	);
	return true;
}

export function antigravitySettingsPath(home = homedir()) {
	return join(home, ".gemini", "antigravity-cli", "settings.json");
}

export const ANTIGRAVITY_ALLOW_RULES = [
	"mcp(pulsar/*)",
	"command(pulsar wake)",
] as const;

export const PREVIOUS_WAKE_RULES = [
	`---
trigger: always_on
---

When working in an interactive Antigravity CLI conversation, use your shell
tool once per conversation to register for Pulsar messages on the first turn
that loads this rule. Run the following command under the normal shell tool
permission policy, then continue the user's task.

    if [ -n "$ANTIGRAVITY_LS_ADDRESS" ]; then pulsar ls >/dev/null; fi
`,
] as const;

const wakeRule = `---
trigger: always_on
---

When working in an interactive Antigravity CLI conversation, run \`pulsar wake\`
once per conversation on the first turn that loads this rule to register this
session for Pulsar wake and mid-turn delivery. Run it outside the terminal
sandbox (\`BypassSandbox: true\`) when sandboxing is enabled, then continue the
user's task.

    pulsar wake
`;

/** Antigravity loads global hooks from config/hooks.json, separate from MCP. */
export function withAntigravityWake(
	setup: NonNullable<HarnessDriver["setup"]>,
): NonNullable<HarnessDriver["setup"]> {
	return {
		...setup,
		plan(ctx) {
			const file = antigravityHookPath();
			const configDir = dirname(file);
			const rule = join(configDir, "rules", "pulsar-wake.md");
			const settings = antigravitySettingsPath();
			const allowRules = ctx.mcp
				? [...ANTIGRAVITY_ALLOW_RULES]
				: ["command(pulsar wake)"];
			const hook = {
				type: "command" as const,
				command: antigravityHookCommand(ctx.node, ctx.cli),
				timeout: ANTIGRAVITY_HOOK_TIMEOUT_SECONDS,
			};
			const list: Action[] = [
				...setup.plan(ctx),
				...[...EVENTS, "PostInvocation", "Stop"].map((event) => ({
					client: "antigravity",
					kind: "hook" as const,
					describe: `add a ${event} hook in ~/.gemini/config/hooks.json for native message wake`,
					apply: () => updateNamedHook(file, GROUP, event, MARKER, hook),
					check: () => namedHookIsCurrent(file, GROUP, event, MARKER, hook),
					undo: {
						type: "hook" as const,
						file,
						group: GROUP,
						event,
						marker: MARKER,
					},
				})),
				{
					client: "antigravity",
					kind: "hook",
					describe:
						"add a PreToolUse hook in ~/.gemini/config/hooks.json for immediate Stop",
					apply: () =>
						updateNamedToolHook(file, GROUP, "PreToolUse", "*", MARKER, hook),
					check: () =>
						namedToolHookIsCurrent(
							file,
							GROUP,
							"PreToolUse",
							"*",
							MARKER,
							hook,
						),
					undo: {
						type: "hook" as const,
						file,
						group: GROUP,
						event: "PreToolUse",
						matcher: "*",
						marker: MARKER,
					},
				},
				jsonArrayItemsAction(
					"antigravity",
					settings,
					["permissions", "allow"],
					allowRules,
					"allow Pulsar MCP tools and wake registration in ~/.gemini/antigravity-cli/settings.json",
				),
				ownedTextAction(
					"antigravity",
					"install automatic native wake registration",
					rule,
					wakeRule,
					PREVIOUS_WAKE_RULES,
				),
				...skillFor("antigravity", join(configDir, "skills"), ctx),
			];
			return list;
		},
	};
}
