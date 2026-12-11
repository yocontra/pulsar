import { createInterface } from "node:readline/promises";
import { meshIsOn } from "../http/config.ts";
import { style } from "../style.ts";
import type { SetupContext, Undo } from "./actions.ts";

export interface StepContext {
	yes: boolean;
	log: (line: string) => void;
	waitEnter: (prompt: string) => Promise<boolean>;
	atEnd: (fn: () => Promise<void> | void) => void;
	recordUndo: (client: string, undo: Undo) => void;
	paths: Pick<SetupContext, "node" | "cli">;
	width?: number;
}

function stepLabel(id: string, ctx: Pick<StepContext, "width">): string {
	if (ctx.width === undefined) return style.harness(id);
	return `${style.harness(id)}${" ".repeat(Math.max(0, ctx.width - id.length - 2) + 1)}`;
}

export interface SetupStep {
	id: string;
	summary: string;
	describe: string;
	question: string;
	skipped?: (flags: Record<string, unknown>, selected: string[]) => boolean;
	status?: (paths: StepContext["paths"]) => Promise<StepStatus>;
	run: (ctx: StepContext) => Promise<boolean>;
}

export type StepStatus = "current" | "stale" | null;

export async function runSetupStep(
	step: SetupStep,
	ctx: StepContext,
	status?: StepStatus,
): Promise<boolean> {
	const known = status !== undefined ? status : await stepStatus(step, ctx);
	if (known === null && !ctx.yes && !(await confirm(step.question))) {
		ctx.log(
			`  ${style.sym.note} ${stepLabel(step.id, ctx)} ${style.dim("skipped")}`,
		);
		return true;
	}
	try {
		return await step.run(ctx);
	} catch (e) {
		ctx.log(
			`  ${style.sym.err} ${stepLabel(step.id, ctx)} ${style.err((e as Error).message.split("\n")[0] ?? "")}`,
		);
		return false;
	}
}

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

import { APPROVAL_HOOKS, type ApprovalHookSpec } from "./shared.ts";

function approvalsStep(spec: ApprovalHookSpec): SetupStep {
	return {
		id: spec.id,
		summary: spec.summary,
		describe: spec.describe,
		question: spec.question,
		skipped: (flags, selected) =>
			flags["no-approvals"] === true ||
			!selected.includes(spec.client) ||
			!meshIsOn(),
		status: async (paths) => {
			const hooks = await spec.load();
			if (!hooks.installed()) return null;
			return hooks.isCurrent(paths) ? "current" : "stale";
		},
		run: async (ctx) => {
			const hooks = await spec.load();
			if (hooks.isCurrent(ctx.paths)) {
				ctx.recordUndo(spec.client, hooks.undo());
				return true;
			}
			const had = Boolean(hooks.installed());
			const undo = hooks.install(ctx.paths);
			ctx.recordUndo(spec.client, undo);
			ctx.log(
				`  ${style.sym.ok} ${stepLabel(spec.id, ctx)} ${
					had
						? `updated the ${spec.eventLabel} hook`
						: `${spec.eventLabel} hook added`
				}`,
			);
			const { localPasskeyCount, NO_LOCAL_PASSKEY } = await import(
				"./passkey-hint.ts"
			);
			if (!(await localPasskeyCount()))
				ctx.log(`  ${style.sym.warn} ${style.dim(NO_LOCAL_PASSKEY)}`);
			return true;
		},
	};
}

export const claudeApprovalsStep: SetupStep = approvalsStep(APPROVAL_HOOKS[0]!);

export const antigravityApprovalsStep: SetupStep = approvalsStep(
	APPROVAL_HOOKS[1]!,
);

export const SETUP_STEPS: SetupStep[] = [
	claudeApprovalsStep,
	antigravityApprovalsStep,
];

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
