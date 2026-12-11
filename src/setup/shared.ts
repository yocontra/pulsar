import { homedir } from "node:os";
import { DaemonClient } from "../client.ts";
import { PROTOCOL_VERSION } from "../types.ts";
import { VERSION } from "../version.ts";
import type { SetupContext, Undo } from "./actions.ts";
import type { SetupState } from "./state.ts";

const HOME = homedir();

export const tilde = (path: string): string => path.replace(HOME, "~");

export const firstLine = (text: string): string =>
	text.trim().split("\n")[0] ?? "";

export function recordUndo(state: SetupState, client: string, undo: Undo) {
	const raw = JSON.stringify(undo);
	if (!state.undo.some((u) => JSON.stringify(u.undo) === raw))
		state.undo.push({ client, undo });
}

/** Connects to the daemon, sends `hello`, runs `fn`, and always closes the socket. */
export async function withDaemonClient<T>(
	fn: (client: DaemonClient) => Promise<T>,
	autoStart = false,
): Promise<T> {
	const client = new DaemonClient();
	try {
		await client.connect(autoStart);
		await client.call("hello", {
			protocol: PROTOCOL_VERSION,
			version: VERSION,
			registration: { role: "cli" },
		});
		return await fn(client);
	} finally {
		client.close();
	}
}

export interface ApprovalHookOps {
	isCurrent: (paths: Pick<SetupContext, "node" | "cli">) => boolean;
	installed: () => string | null;
	installedTimeout: () => number | null;
	install: (paths: Pick<SetupContext, "node" | "cli">) => Undo;
	remove: () => boolean;
	undo: () => Undo;
	expectedTimeoutS: number;
}

export interface ApprovalHookSpec {
	id: "claude-approvals" | "antigravity-approvals";
	client: "claude" | "antigravity";
	label: string;
	eventLabel: string;
	summary: string;
	describe: string;
	question: string;
	rerunCmd: string;
	fallbackLabel: string;
	offLabel: string;
	load: () => Promise<ApprovalHookOps>;
}

export const APPROVAL_HOOKS: readonly ApprovalHookSpec[] = [
	{
		id: "claude-approvals",
		client: "claude",
		label: "Claude Code",
		eventLabel: "PermissionRequest",
		summary: "relay Claude Code permission prompts to the app",
		describe:
			"Claude Code: add a PermissionRequest hook to ~/.claude/settings.json, so permission prompts also show in the app (answered with Face ID / Touch ID; the terminal prompt still works and the first answer wins)",
		question: "Relay Claude Code permission prompts to the Pulsar app?",
		rerunCmd: "pulsar setup",
		fallbackLabel: "the prompt falls back to the terminal",
		offLabel: "Claude Code approvals hook",
		load: async () => {
			const m = await import("../harnesses/claude.ts");
			return {
				isCurrent: m.approvalHookIsCurrent,
				installed: m.installedApprovalHook,
				installedTimeout: m.installedApprovalHookTimeout,
				install: m.installApprovalHook,
				remove: m.removeApprovalHook,
				undo: m.approvalHookUndo,
				expectedTimeoutS: m.APPROVAL_HOOK_TIMEOUT_S,
			};
		},
	},
	{
		id: "antigravity-approvals",
		client: "antigravity",
		label: "Google Antigravity",
		eventLabel: "PreToolUse approvals",
		summary: "relay Google Antigravity permission prompts to the app",
		describe:
			"Google Antigravity: add a PreToolUse hook to ~/.gemini/config/hooks.json, so permission prompts also show in the app (answered with Face ID / Touch ID; unanswered prompts fall back to the terminal)",
		question: "Relay Google Antigravity permission prompts to the Pulsar app?",
		rerunCmd: "pulsar setup --client antigravity",
		fallbackLabel: "falls back to the terminal",
		offLabel: "Antigravity approvals hook",
		load: async () => {
			const [m, cfg] = await Promise.all([
				import("./antigravity.ts"),
				import("../harnesses/antigravity-hook-config.ts"),
			]);
			return {
				isCurrent: m.antigravityApprovalHookIsCurrent,
				installed: m.installedAntigravityApprovalHook,
				installedTimeout: m.installedAntigravityApprovalHookTimeout,
				install: m.installAntigravityApprovalHook,
				remove: m.removeAntigravityApprovalHook,
				undo: m.antigravityApprovalHookUndo,
				expectedTimeoutS: cfg.ANTIGRAVITY_APPROVAL_HOOK_TIMEOUT_S,
			};
		},
	},
];

export async function installedApprovalHooks() {
	const list = await Promise.all(
		APPROVAL_HOOKS.map(async (spec) => {
			const ops = await spec.load();
			return ops.installed() ? { spec, ops } : null;
		}),
	);
	return list.filter((x): x is NonNullable<typeof x> => x !== null);
}
