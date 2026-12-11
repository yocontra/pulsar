import { CheckIcon, ChevronRightIcon, XIcon } from "lucide-react";
import { useState } from "react";
import { errorText, ProveCancelled } from "../../api/client.ts";
import type { AgentRow, RepoScript, ScriptRunResult } from "../../api/types.ts";
import { controlApi } from "./api.ts";
import {
	BusyButton,
	CTRL_CARD,
	CTRL_CMD,
	CTRL_TOP,
	useAsyncLoad,
} from "./shared.tsx";

const OUTPUT =
	"m-0 px-3 py-2 rounded-[var(--ds-radius-md)] bg-[var(--ds-term-bg)] text-[var(--ds-term-text)] font-mono text-[length:var(--ds-text-caption)] leading-[1.45] max-h-[220px] overflow-auto whitespace-pre-wrap [overflow-wrap:anywhere]";

export function ScriptsBody({
	agent,
	mobile,
}: {
	agent: AgentRow;
	mobile?: boolean;
}) {
	const {
		data,
		loading,
		error: loadError,
		reload,
	} = useAsyncLoad(
		(signal) => controlApi.agentScripts(agent.id, signal),
		[agent.id],
		"Could not load repository scripts.",
	);
	const scripts = data?.scripts ?? null;
	const [runningId, setRunningId] = useState<string | null>(null);
	const [results, setResults] = useState<Record<string, ScriptRunResult>>({});
	const [runErrors, setRunErrors] = useState<Record<string, string>>({});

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
		<div className={`ds-stack gap-3${mobile ? " ctrl-mobile" : ""}`}>
			<p className="ds-muted m-0">
				Detected scripts in{" "}
				<code>{agent.project ?? agent.cwd ?? "workspace"}</code>. Running a
				script requires passkey confirmation.
			</p>
			{loading ? (
				<p className="ds-muted m-0" role="status">
					Loading scripts…
				</p>
			) : loadError ? (
				<div className="ds-stack gap-3">
					<p className="ds-alert" role="alert">
						{loadError}
					</p>
					<div className="ds-row justify-end flex-wrap pt-1">
						<button type="button" className="ds-btn" onClick={reload}>
							Retry
						</button>
					</div>
				</div>
			) : !scripts || scripts.length === 0 ? (
				<p className="ds-empty m-0 border border-dashed border-[var(--ds-border-strong)] rounded-xl">
					No scripts detected in package.json, Makefile, or justfile.
				</p>
			) : (
				<ul className="ds-stack gap-2 m-0 p-0 list-none">
					{scripts.map((s) => {
						const running = runningId === s.id;
						const result = results[s.id];
						const runErr = runErrors[s.id];
						return (
							<li key={s.id} className={CTRL_CARD}>
								<div className={CTRL_TOP}>
									<div className="ds-stack gap-1 flex-1">
										<div className="ds-row flex-wrap font-semibold text-[var(--ds-text)]">
											<span>{s.name}</span>
											<span className="ds-pill font-mono">{s.runner}</span>
											<span className="ds-pill font-mono">{s.source}</span>
										</div>
									</div>
									<BusyButton
										className="ds-btn is-primary is-sm"
										busy={running}
										disabled={runningId !== null}
										busyLabel="Running…"
										icon={
											<ChevronRightIcon
												className="size-3.5"
												aria-hidden="true"
											/>
										}
										label="Run"
										onClick={() => void runScript(s)}
									/>
								</div>
								<pre className={CTRL_CMD}>
									<code>{s.command}</code>
								</pre>
								{runErr && (
									<p className="ds-alert" role="alert">
										{runErr}
									</p>
								)}
								{result && (
									<div className="ds-stack gap-2 pt-2 border-t border-[var(--ds-hairline)]">
										<div className={`${CTRL_TOP} ds-muted`}>
											<span
												className={`ds-pill font-mono ${result.ok ? "ds-tone-ok" : "ds-tone-danger"}`}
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
											<pre className={OUTPUT}>{result.stdout}</pre>
										)}
										{result.stderr && (
											<pre
												className={`${OUTPUT} text-[var(--ds-danger-text)] bg-[var(--ds-danger-soft)]`}
											>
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
