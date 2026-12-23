import { WorkflowIcon } from "lucide-react";
import { api } from "../../api/client.ts";
import type { WorkflowInfo, WorkflowRunInfo } from "../../api/types.ts";
import { ago, EmptyState } from "../../ds/index.ts";
import { useFlightDeckAction } from "./FlightDeckBody.tsx";
import { pillTone, runLabel } from "./LanesTab.tsx";

export function WorkflowsTab({
	onRepeat,
	workflows,
	wfRuns,
	busy,
	setBusy,
	loadAll,
}: {
	onRepeat: (name: string) => void;
	workflows: WorkflowInfo[];
	wfRuns: WorkflowRunInfo[];
	busy: boolean;
	setBusy: (b: boolean) => void;
	loadAll: () => Promise<void>;
}) {
	const runAction = useFlightDeckAction(busy, setBusy, loadAll);
	function runWorkflow(name: string) {
		return runAction(
			() =>
				api.actPost<{ run: WorkflowRunInfo }>(
					"workflows.manage",
					{},
					`/workflows/${encodeURIComponent(name)}/run`,
					{ name, args: {} },
				),
			(res) => `Workflow ${name} finished: ${runLabel(res.run.status)}`,
			"run the workflow",
		);
	}

	return (
		<>
			<div className="ds-muted min-w-0 [overflow-wrap:anywhere]">
				Run a script from <code>~/.local/state/pulsar/workflows/</code>.
			</div>
			<div className="ds-stack gap-2">
				{workflows.length === 0 ? (
					<EmptyState text="No workflow scripts saved yet." />
				) : (
					workflows.map((w) => (
						<div key={w.name} className="fd-card" data-workflow-name={w.name}>
							<div className="fd-card-head">
								<div>
									<div className="fd-title">{w.name}</div>
									{w.description && (
										<div className="fd-sub">{w.description}</div>
									)}
									<code className="fd-path">{w.path}</code>
								</div>
								<div className="ds-row gap-2 flex-wrap">
									<button
										type="button"
										className="ds-btn"
										disabled={busy}
										onClick={() => onRepeat(w.name)}
									>
										Repeat…
									</button>
									<button
										type="button"
										className="ds-btn is-primary"
										disabled={busy}
										onClick={() => void runWorkflow(w.name)}
									>
										<WorkflowIcon className="size-3.5" aria-hidden="true" />
										<span>Run</span>
									</button>
								</div>
							</div>
						</div>
					))
				)}
			</div>
			{wfRuns.length > 0 && (
				<section className="ds-stack gap-2" aria-label="Workflow runs">
					<h2 className="ds-label-cap m-0">Recent runs ({wfRuns.length})</h2>
					{wfRuns.map((r) => (
						<div key={r.id} className="fd-card">
							<div className="fd-card-head">
								<div>
									<span className="fd-title">{r.name}</span>
								</div>
								<span className={pillTone(r.status)}>
									{runLabel(r.status)}{" "}
									{r.exitCode !== null ? `· Exit ${r.exitCode}` : ""}
								</span>
							</div>
							<div className="ds-muted">Started {ago(r.startedAt)}</div>
							{[r.stdout, r.stderr].map(
								(output, i) =>
									output && (
										<pre
											key={i}
											role="group"
											aria-label={i ? "Standard error" : "Standard output"}
											className="m-0 p-2 min-w-0 rounded-[var(--ds-radius-md)] bg-[var(--ds-bg-sunken)] font-mono text-[length:var(--ds-text-caption)] overflow-x-auto whitespace-pre-wrap [overflow-wrap:anywhere]"
										>
											{output.trim()}
										</pre>
									),
							)}
						</div>
					))}
				</section>
			)}
		</>
	);
}
