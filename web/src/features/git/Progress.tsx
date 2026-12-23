import { LoaderCircleIcon } from "lucide-react";
import { useNow } from "../../data/clock.ts";
import { type GitRunner, type Phase, STEP_LABEL } from "./run.ts";

function Elapsed({ since }: { since: number }) {
	const now = useNow();
	const s = Math.max(0, Math.floor((now - since) / 1000));
	return (
		<span className="ds-num text-[var(--ds-text-3)]">
			{Math.floor(s / 60)}:{String(s % 60).padStart(2, "0")}
		</span>
	);
}

export function Progress({
	phase,
	run,
	mobile,
}: {
	phase: Exclude<Phase, { kind: "idle" }>;
	run: GitRunner;
	mobile: boolean;
}) {
	if (phase.kind === "done")
		return (
			<div className="g-progress done" role="status">
				{phase.href ? (
					<a
						className="g-progress-text"
						href={phase.href}
						target="_blank"
						rel="noopener noreferrer"
					>
						{phase.text}
					</a>
				) : (
					<span className="g-progress-text">{phase.text}</span>
				)}
			</div>
		);
	if (phase.kind === "paused" && mobile)
		return (
			<div className="g-paused grid gap-2.5" role="status">
				<p className="m-0 text-center text-[length:var(--ds-text-secondary)] text-[var(--ds-text-2)]">
					Step {phase.index + 1} of {phase.total}. Tap to continue: the passkey
					check needs a new tap.
				</p>
				<button type="button" className="m-btn" onClick={run.resume}>
					Continue with {run.stepName[phase.step]}
				</button>
				<button type="button" className="m-btn gray" onClick={run.cancel}>
					Stop
				</button>
			</div>
		);
	if (phase.kind === "paused")
		return (
			<div className="g-progress paused" role="status">
				<span>
					Step {phase.index + 1} of {phase.total}
				</span>
				<button
					type="button"
					className="ds-btn is-sm is-primary"
					onClick={run.resume}
				>
					Confirm {run.stepName[phase.step]}
				</button>
				<button
					type="button"
					className="ds-btn is-sm is-ghost"
					onClick={run.cancel}
				>
					Stop
				</button>
			</div>
		);
	return (
		<div className="g-progress" role="status">
			<LoaderCircleIcon
				aria-hidden="true"
				className="ds-spin-anim size-[15px] text-[var(--ds-busy)]"
			/>
			<span>
				{STEP_LABEL[phase.step]}…
				{phase.total > 1 && (
					<span className="ds-num text-[var(--ds-text-3)]">
						{" "}
						{phase.index + 1}/{phase.total}
					</span>
				)}
			</span>
			<Elapsed since={phase.since} />
		</div>
	);
}
