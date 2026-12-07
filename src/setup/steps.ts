import { createInterface } from "node:readline/promises";
import { meshIsOn } from "../http/config.ts";
import { style } from "../style.ts";
import type { SetupContext, Undo } from "./actions.ts";

/** What a setup step gets from `pulsar setup` (or `pulsar mesh on`). */
export interface StepContext {
	/** `--yes`: no questions; a fix that needs the user fails instead of waiting. */
	yes: boolean;
	log: (line: string) => void;
	/** Waits for Enter after a fix; false with `--yes`, without a terminal, or on `q`. */
	waitEnter: (prompt: string) => Promise<boolean>;
	/** Runs `fn` at the very end, after the summary and doctor (the mesh ends with the QR code). */
	atEnd: (fn: () => Promise<void> | void) => void;
	/** Records how to undo a change, so `pulsar setup --uninstall` takes it back. */
	recordUndo: (client: string, undo: Undo) => void;
	/** Where the stable copy lives and which node runs it (for hook commands). */
	paths: Pick<SetupContext, "node" | "cli">;
}

/**
 * One section of `pulsar setup` after the agent configs: it asks once
 * (`question`; `--yes` accepts), then runs. Add a step by appending to
 * `SETUP_STEPS`.
 */
export interface SetupStep {
	id: string;
	/** One line for the plan, e.g. "check Tailscale, install the background service". */
	describe: string;
	question: string;
	/**
	 * True when the step doesn't apply: the user turned it off (a flag or an
	 * env variable), or the client it is for isn't selected (`selected`: ids).
	 */
	skipped?: (flags: Record<string, unknown>, selected: string[]) => boolean;
	/**
	 * Read-only: "current" when an earlier run already set it up as this build
	 * would, "stale" when it is set up but out of date. Either way the earlier
	 * answer stands: the step runs (keeps or repairs it) without asking again.
	 * Null when it isn't set up: the step asks.
	 */
	status?: (paths: StepContext["paths"]) => Promise<StepStatus>;
	/** Resolves false when the step could not finish. */
	run: (ctx: StepContext) => Promise<boolean>;
}

export type StepStatus = "current" | "stale" | null;

/**
 * Runs one step: asks first only when it isn't set up yet (and not `--yes`),
 * so an existing install never gets the same question twice. False on failure.
 */
export async function runSetupStep(
	step: SetupStep,
	ctx: StepContext,
	status?: StepStatus,
): Promise<boolean> {
	const known = status !== undefined ? status : await stepStatus(step, ctx);
	if (known === null && !ctx.yes && !(await confirm(step.question))) {
		ctx.log(
			`  ${style.sym.note} ${style.harness(step.id)} ${style.dim("skipped")}`,
		);
		return true;
	}
	try {
		return await step.run(ctx);
	} catch (e) {
		ctx.log(
			`  ${style.sym.err} ${style.harness(step.id)} ${style.err((e as Error).message.split("\n")[0] ?? "")}`,
		);
		return false;
	}
}

/** A step's `status`, where a failure to read it counts as not set up. */
export async function stepStatus(
	step: SetupStep,
	ctx: Pick<StepContext, "paths">,
): Promise<StepStatus> {
	try {
		return (await step.status?.(ctx.paths)) ?? null;
	} catch {
		return null;
	}
}

/**
 * Claude Code permission prompts relayed to the app (approvals). Only in the
 * mesh: the app is where they are answered, so setup runs it only when the
 * mesh is on, and `pulsar mesh on` runs it too. `--no-approvals` skips it
 * and removes an earlier hook; `pulsar mesh off` and `--uninstall` remove it.
 */
export const claudeApprovalsStep: SetupStep = {
	id: "claude-approvals",
	describe:
		"Claude Code: add a PermissionRequest hook to ~/.claude/settings.json, so permission prompts also show in the app (answered with Face ID / Touch ID; the terminal prompt still works and the first answer wins)",
	question: "Relay Claude Code permission prompts to the Pulsar app?",
	skipped: (flags, selected) =>
		flags["no-approvals"] === true ||
		!selected.includes("claude") ||
		!meshIsOn(),
	status: async (paths) => {
		const { approvalHookIsCurrent, installedApprovalHook } = await import(
			"../harnesses/claude.ts"
		);
		if (!installedApprovalHook()) return null;
		return approvalHookIsCurrent(paths) ? "current" : "stale";
	},
	run: async (ctx) => {
		const {
			approvalHookIsCurrent,
			approvalHookUndo,
			installApprovalHook,
			installedApprovalHook,
		} = await import("../harnesses/claude.ts");
		if (approvalHookIsCurrent(ctx.paths)) {
			ctx.recordUndo("claude", approvalHookUndo());
			ctx.log(
				`  ${style.sym.ok} ${style.harness("claude-approvals")} PermissionRequest hook in ~/.claude/settings.json is up to date`,
			);
			return true;
		}
		const had = Boolean(installedApprovalHook());
		const undo = installApprovalHook(ctx.paths);
		ctx.recordUndo("claude", undo);
		ctx.log(
			`  ${style.sym.ok} ${style.harness("claude-approvals")} ${
				had
					? "updated the PermissionRequest hook in ~/.claude/settings.json (its command or timeout was out of date)"
					: "PermissionRequest hook in ~/.claude/settings.json"
			}`,
		);
		const { localPasskeyCount, NO_LOCAL_PASSKEY } = await import(
			"./passkey-hint.ts"
		);
		// Unknown (no daemon yet) counts as none: setup offers a code at the end.
		if (!(await localPasskeyCount())) ctx.log(`  ! ${NO_LOCAL_PASSKEY}`);
		return true;
	},
};

/**
 * The steps `pulsar setup` runs, in order, after configuring the agents. The
 * mesh is not one of them: setup asks about it at the end (`pulsar mesh on`).
 */
export const SETUP_STEPS: SetupStep[] = [claudeApprovalsStep];

/** Asks a yes/no question at the terminal; Enter gives `byDefault`. */
export async function confirm(
	question: string,
	byDefault = true,
): Promise<boolean> {
	const rl = createInterface({ input: process.stdin, output: process.stdout });
	try {
		const answer = (
			await rl.question(
				`${style.bold(question)} ${style.dim(byDefault ? "[Y/n]" : "[y/N]")} `,
			)
		)
			.trim()
			.toLowerCase();
		return answer === "" ? byDefault : answer === "y" || answer === "yes";
	} catch {
		return false;
	} finally {
		rl.close();
	}
}

export function stepContext(
	yes: boolean,
	atEnd: StepContext["atEnd"],
	recordUndo: StepContext["recordUndo"],
	paths: StepContext["paths"],
): StepContext {
	return {
		yes,
		atEnd,
		recordUndo,
		paths,
		log: (line) => console.log(line),
		waitEnter: async (prompt) => {
			if (yes || !process.stdin.isTTY) return false;
			const rl = createInterface({
				input: process.stdin,
				output: process.stdout,
			});
			try {
				const a = await rl.question(`  ${prompt} (q to stop) `);
				return a.trim().toLowerCase() !== "q";
			} catch {
				return false;
			} finally {
				rl.close();
			}
		},
	};
}
