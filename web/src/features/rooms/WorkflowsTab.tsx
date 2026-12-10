import { WorkflowIcon } from "lucide-react";
import { api, errorText, ProveCancelled, request } from "../../api/client.ts";
import type { WorkflowInfo, WorkflowRunInfo } from "../../api/types.ts";
import { ago, plural } from "../../ds/index.ts";
import { showToast } from "../../lib/store.ts";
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
	async function runWorkflow(name: string) {
		if (busy) return;
		setBusy(true);
		try {
			const res = await api.acting(
				"workflows.manage",
				{},
				{ name, args: {} },
				(assertion) =>
					request<{ run: WorkflowRunInfo }>(
						`/workflows/${encodeURIComponent(name)}/run`,
						{
							method: "POST",
							body: {
								name,
								args: {},
								...(assertion !== undefined ? { assertion } : {}),
							},
						},
					),
			);
			showToast(`Workflow ${name} finished (${res.run.status})`, "ok");
			await loadAll();
		} catch (e) {
			if (!(e instanceof ProveCancelled))
				showToast(errorText(e, "Workflow failed."), "warn");
		} finally {
			setBusy(false);
		}
	}

	return (
		<>
			<div className="fd-muted">
				Durable TypeScript/JS workflow scripts stored in{" "}
				<code>~/.local/state/pulsar/workflows/</code> (outside project repos).
			</div>
			<div className="fd-list">
				{workflows.length === 0 ? (
					<div className="fd-card fd-muted">No workflow scripts saved yet.</div>
				) : (
					workflows.map((w) => (
						<div key={w.name} className="fd-card" data-workflow-name={w.name}>
							<div className="fd-card-head">
								<div>
									<div className="fd-title">workflow:{w.name}</div>
									{w.description && (
										<div className="fd-sub">{w.description}</div>
									)}
									<div className="fd-muted">{w.path}</div>
								</div>
								<button
									type="button"
									className="fd-btn is-primary"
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
				<section className="fd-list" aria-label="Workflow runs">
					<h2 className="fd-group-title">
						Recent runs ({plural(wfRuns.length, "run")})
					</h2>
					{wfRuns.map((r) => (
						<div key={r.id} className="fd-card">
							<div className="fd-card-head">
								<div>
									<span className="fd-title">workflow:{r.name}</span>{" "}
									<span className="fd-muted">({r.id})</span>
								</div>
								<span className={`fd-pill ${pillTone(r.status)}`}>
									{r.status} {r.exitCode !== null ? `· exit ${r.exitCode}` : ""}
								</span>
							</div>
							<div className="fd-muted">Started {ago(r.startedAt)}</div>
							{(r.stdout || r.stderr) && (
								<pre className="fd-output">{(r.stdout || r.stderr).trim()}</pre>
							)}
						</div>
					))}
				</section>
			)}
		</>
	);
}
