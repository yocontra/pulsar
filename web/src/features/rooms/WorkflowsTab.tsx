import { WorkflowIcon } from "lucide-react";
import { api } from "../../api/client.ts";
import type { WorkflowInfo, WorkflowRunInfo } from "../../api/types.ts";
import { ago, plural } from "../../ds/index.ts";
import { useFlightDeckAction } from "./FlightDeckBody.tsx";
import { pillTone } from "./LanesTab.tsx";

export function WorkflowsTab({
	workflows,
	wfRuns,
	busy,
	setBusy,
	loadAll,
}: {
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
			(res) => `Workflow ${name} finished (${res.run.status})`,
			"Workflow failed.",
		);
	}

	return (
		<>
			<div className="ds-muted">
				Durable TypeScript/JS workflow scripts stored in{" "}
				<code>~/.local/state/pulsar/workflows/</code> (outside project repos).
			</div>
			<div className="ds-stack gap-2">
				{workflows.length === 0 ? (
					<div className="fd-card ds-muted">No workflow scripts saved yet.</div>
				) : (
					workflows.map((w) => (
						<div key={w.name} className="fd-card" data-workflow-name={w.name}>
							<div className="fd-card-head">
								<div>
									<div className="fd-title">workflow:{w.name}</div>
									{w.description && (
										<div className="fd-sub">{w.description}</div>
									)}
									<div className="ds-muted">{w.path}</div>
								</div>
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
					))
				)}
			</div>
			{wfRuns.length > 0 && (
				<section className="ds-stack gap-2" aria-label="Workflow runs">
					<h2 className="ds-label-cap m-0">
						Recent runs ({plural(wfRuns.length, "run")})
					</h2>
					{wfRuns.map((r) => (
						<div key={r.id} className="fd-card">
							<div className="fd-card-head">
								<div>
									<span className="fd-title">workflow:{r.name}</span>{" "}
									<span className="ds-muted">({r.id})</span>
								</div>
								<span className={pillTone(r.status)}>
									{r.status} {r.exitCode !== null ? `· exit ${r.exitCode}` : ""}
								</span>
							</div>
							<div className="ds-muted">Started {ago(r.startedAt)}</div>
							{(r.stdout || r.stderr) && (
								<pre className="m-0 p-2 rounded-[var(--ds-radius-md)] bg-[var(--ds-bg-sunken)] font-mono text-[length:var(--ds-text-caption)] overflow-x-auto whitespace-pre-wrap break-words">
									{(r.stdout || r.stderr).trim()}
								</pre>
							)}
						</div>
					))}
				</section>
			)}
		</>
	);
}
