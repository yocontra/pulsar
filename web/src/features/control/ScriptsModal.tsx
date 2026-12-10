import { CheckIcon, ChevronRightIcon, Loader2Icon, XIcon } from "lucide-react";
import { useEffect, useState } from "react";
import { errorText, ProveCancelled } from "../../api/client.ts";
import type { AgentRow, RepoScript, ScriptRunResult } from "../../api/types.ts";
import { controlApi } from "./api.ts";

export function ScriptsBody({
	agent,
	mobile,
}: {
	agent: AgentRow;
	mobile?: boolean;
}) {
	const [scripts, setScripts] = useState<RepoScript[] | null>(null);
	const [loading, setLoading] = useState(true);
	const [loadError, setLoadError] = useState<string | null>(null);
	const [runningId, setRunningId] = useState<string | null>(null);
	const [results, setResults] = useState<Record<string, ScriptRunResult>>({});
	const [runErrors, setRunErrors] = useState<Record<string, string>>({});

	const load = (signal?: AbortSignal) => {
		setLoading(true);
		setLoadError(null);
		controlApi
			.agentScripts(agent.id, signal)
			.then((res) => {
				if (signal?.aborted) return;
				setScripts(res.scripts);
			})
			.catch((err) => {
				if (signal?.aborted) return;
				setLoadError(errorText(err, "Could not load repository scripts."));
			})
			.finally(() => {
				if (!signal?.aborted) setLoading(false);
			});
	};

	useEffect(() => {
		const ac = new AbortController();
		load(ac.signal);
		return () => ac.abort();
	}, [agent.id]);

	async function runScript(script: RepoScript) {
		if (runningId) return;
		setRunningId(script.id);
		setRunErrors((prev) => {
			const next = { ...prev };
			delete next[script.id];
			return next;
		});
		try {
			const res = await controlApi.runAgentScript(agent.id, script.id);
			setResults((prev) => ({ ...prev, [script.id]: res }));
		} catch (err) {
			if (err instanceof ProveCancelled) return;
			setRunErrors((prev) => ({
				...prev,
				[script.id]: errorText(err, "Script execution failed."),
			}));
		} finally {
			setRunningId(null);
		}
	}

	return (
		<div className={`ctrl-body${mobile ? " ctrl-mobile" : ""}`}>
			<p className="ctrl-muted">
				Detected scripts in{" "}
				<code>{agent.project ?? agent.cwd ?? "workspace"}</code>. Running a
				script requires passkey confirmation.
			</p>
			{loading ? (
				<p className="ctrl-muted" role="status">
					Loading scripts…
				</p>
			) : loadError ? (
				<div className="ctrl-body">
					<p className="ctrl-alert" role="alert">
						{loadError}
					</p>
					<div className="ctrl-actions">
						<button type="button" className="ctrl-btn" onClick={() => load()}>
							Retry
						</button>
					</div>
				</div>
			) : !scripts || scripts.length === 0 ? (
				<p className="ctrl-empty">
					No scripts detected in package.json, Makefile, or justfile.
				</p>
			) : (
				<ul className="ctrl-scripts-list">
					{scripts.map((s) => {
						const running = runningId === s.id;
						const result = results[s.id];
						const runErr = runErrors[s.id];
						return (
							<li key={s.id} className="ctrl-script-card">
								<div className="ctrl-script-top">
									<div className="ctrl-script-info">
										<div className="ctrl-script-title">
											<span>{s.name}</span>
											<span className="ctrl-badge">{s.runner}</span>
											<span className="ctrl-badge">{s.source}</span>
										</div>
									</div>
									<button
										type="button"
										className="ctrl-btn is-primary is-sm"
										disabled={runningId !== null}
										onClick={() => void runScript(s)}
									>
										{running ? (
											<>
												<Loader2Icon
													className="size-3.5 animate-spin"
													aria-hidden="true"
												/>
												Running…
											</>
										) : (
											<>
												<ChevronRightIcon
													className="size-3.5"
													aria-hidden="true"
												/>
												Run
											</>
										)}
									</button>
								</div>
								<pre className="ctrl-cmd">
									<code>{s.command}</code>
								</pre>
								{runErr && (
									<p className="ctrl-alert" role="alert">
										{runErr}
									</p>
								)}
								{result && (
									<div className="ctrl-run-box">
										<div className="ctrl-run-meta">
											<span
												className={`ctrl-badge ${result.ok ? "is-ok" : "is-fail"}`}
											>
												{result.ok ? (
													<CheckIcon className="size-3" aria-hidden="true" />
												) : (
													<XIcon className="size-3" aria-hidden="true" />
												)}
												{result.exitCode === null
													? result.ok
														? "Finished"
														: "Failed"
													: `Exit ${result.exitCode}`}
											</span>
											<span>{result.durationMs}ms</span>
										</div>
										{result.stdout && (
											<pre className="ctrl-output">{result.stdout}</pre>
										)}
										{result.stderr && (
											<pre className="ctrl-output ctrl-output-err">
												{result.stderr}
											</pre>
										)}
									</div>
								)}
							</li>
						);
					})}
				</ul>
			)}
		</div>
	);
}
