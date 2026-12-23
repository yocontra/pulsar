import type {
	GitCommitParams,
	GitCommitResult,
	GitPrResult,
	GitPushResult,
} from "../../api/types.ts";
import { httpsOnly, type Step } from "./model.ts";

export type Phase =
	| { kind: "idle" }
	| {
			kind: "running";
			step: Step;
			index: number;
			total: number;
			since: number;
	  }
	| { kind: "paused"; step: Step; index: number; total: number }
	| { kind: "done"; text: string; href?: string };

export type CommitChoice = Pick<
	GitCommitParams,
	"files" | "message" | "newBranch" | "confirmDefault"
>;

export type Failure =
	| "cancelled"
	| "confirm_busy"
	| "confirm_default"
	| "not_allowed"
	| "other";

export interface StepDeps {
	remote: boolean;
	working: boolean;
	status:
		| {
				onDefault: boolean;
				branch: string | null;
				defaultBranch: string | null;
		  }
		| undefined;
	act: (step: Step, params: object) => Promise<unknown>;
	classify: (e: unknown) => Failure;
	askBusy: (what: "Commit" | "Push") => Promise<boolean>;
	askDefault: (branch: string) => Promise<boolean>;
	waitTap: (p: Extract<Phase, { kind: "paused" }>) => Promise<boolean>;
	needsTap: boolean;
	progress: (p: Phase) => void;
	refresh: () => void;
	live: () => boolean;
	failed: (e: unknown, f: Failure, step: Step) => void;
	now?: () => number;
}

function paramsFor(
	step: Step,
	commit: CommitChoice | undefined,
	flags: { busy: boolean; onDefault: boolean },
): object {
	if (step === "commit")
		return {
			files: commit!.files,
			message: commit!.message,
			...(commit!.newBranch ? { newBranch: commit!.newBranch } : {}),
			...(flags.busy ? { confirmBusy: true } : {}),
			...(commit!.confirmDefault || flags.onDefault
				? { confirmDefault: true }
				: {}),
		};
	if (step === "push")
		return {
			...(flags.busy ? { confirmBusy: true } : {}),
			...(flags.onDefault ? { confirmDefault: true } : {}),
		};
	return {};
}

export async function runSteps(
	steps: Step[],
	commit: CommitChoice | undefined,
	d: StepDeps,
): Promise<Phase> {
	const now = d.now ?? Date.now;
	const flags = { busy: false, onDefault: !!commit?.confirmDefault };
	const idle: Phase = { kind: "idle" };
	const first = steps[0];
	if (d.working && (first === "commit" || first === "push")) {
		if (!(await d.askBusy(first === "commit" ? "Commit" : "Push"))) return idle;
		flags.busy = true;
	}
	if (first === "push" && d.status?.onDefault) {
		if (!(await d.askDefault(d.status.branch ?? "the default branch")))
			return idle;
		flags.onDefault = true;
	}
	let todo = [...steps];
	let last: Phase = idle;
	for (let i = 0; i < todo.length; i++) {
		const step = todo[i]!;
		d.progress({
			kind: "running",
			step,
			index: i,
			total: todo.length,
			since: now(),
		});
		let result: unknown;
		try {
			result = await d.act(step, paramsFor(step, commit, flags));
		} catch (e) {
			if (!d.live()) return last;
			d.refresh();
			const f = d.classify(e);
			if (f === "cancelled") return idle;
			if (f === "confirm_busy" && step !== "pr") {
				if (!(await d.askBusy(step === "commit" ? "Commit" : "Push")))
					return idle;
				flags.busy = true;
				i--;
				continue;
			}
			if (f === "confirm_default" && step !== "pr") {
				if (!(await d.askDefault(d.status?.branch ?? "the default branch")))
					return idle;
				flags.onDefault = true;
				i--;
				continue;
			}
			if (d.remote && i > 0 && f === "not_allowed") {
				const go = await d.waitTap({
					kind: "paused",
					step,
					index: i,
					total: todo.length,
				});
				if (!go) return last;
				i--;
				continue;
			}
			d.failed(e, f, step);
			return idle;
		}
		if (!d.live()) return last;
		d.refresh();
		if (step === "commit") {
			const c = result as GitCommitResult;
			last = { kind: "done", text: `Committed ${c.sha}` };
			if (c.branch && c.branch === d.status?.defaultBranch)
				todo = todo.filter((s) => s !== "pr");
		} else if (step === "push") {
			const p = result as GitPushResult;
			last = {
				kind: "done",
				text: p.pushed ? `Pushed to ${p.upstream}` : "Already up to date",
			};
		} else {
			const p = result as GitPrResult;
			const href = httpsOnly(p.pr.url);
			last = {
				kind: "done",
				text: p.created
					? `Created PR #${p.pr.number}`
					: `PR #${p.pr.number} is open`,
				...(href ? { href } : {}),
			};
		}
		if (d.remote && d.needsTap && i + 1 < todo.length) {
			const go = await d.waitTap({
				kind: "paused",
				step: todo[i + 1]!,
				index: i + 1,
				total: todo.length,
			});
			if (!go) return last;
		}
	}
	return last;
}
