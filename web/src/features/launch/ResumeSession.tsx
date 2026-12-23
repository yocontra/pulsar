import { useEffect } from "react";
import type { AgentRow, LaunchHarness } from "../../api/types.ts";
import { useAgent } from "../../data/index.ts";
import { navigate } from "../../lib/router.ts";
import { observer } from "../../lib/signals.ts";
import { can } from "../../lib/store.ts";
import { newNonce, stepText, useLaunchAttempt } from "./state.ts";

export default observer(function ResumeSession({
	agent,
	mobile,
}: {
	agent: AgentRow;
	mobile?: boolean;
}) {
	const run = useLaunchAttempt(`resume:${agent.id}`);
	const { launch } = run;
	const row = useAgent(agent.id);
	useEffect(() => {
		if (launch?.step === "failed" && !launch.uncertain) {
			run.clear();
			run.setError(launch.error ?? "Couldn't resume the session.");
		}
		if (launch?.step !== "done") return;
		run.clear();
		if (launch.agentId && launch.agentId !== agent.id)
			navigate({ view: "agent", id: launch.agentId }, { replace: true });
		else void row.refetch();
	}, [launch?.step, launch?.agentId, agent.id]);
	if (!can("launch") || !agent.cwd || !agent.sessionId) return null;
	const pending = run.busy || (!!launch && launch.step !== "failed");
	async function resume() {
		if (pending || !agent.cwd || !agent.sessionId) return;
		if (run.attempt) {
			if (run.missing) await run.run(run.attempt.machine, run.attempt.params);
			else await run.check();
			return;
		}
		await run.run(agent.machineId, {
			nonce: newNonce(),
			cwd: agent.cwd,
			harness: agent.harness as LaunchHarness,
			workspace: "current",
			resumeSessionId: agent.sessionId,
		});
	}
	const label = pending
		? launch
			? stepText(launch)
			: "Resuming…"
		: run.attempt
			? run.missing
				? "Try again"
				: "Check if it started"
			: "Resume session";
	return (
		<>
			{" "}
			{launch?.uncertain ? (
				<button
					type="button"
					className={mobile ? "m-btn" : "btn"}
					onClick={run.clear}
				>
					Dismiss
				</button>
			) : (
				<button
					type="button"
					className={mobile ? "m-btn" : "btn"}
					disabled={pending}
					onClick={() => void resume()}
				>
					{label}
				</button>
			)}
			{(run.error || launch?.step === "failed") && (
				<span
					role="alert"
					className="block mt-1 text-(--ds-danger-text) text-(length:--ds-text-caption) [overflow-wrap:anywhere]"
				>
					{run.error || launch?.error || "Couldn't resume the session."}
				</span>
			)}
			{launch?.uncertain && launch.session && (
				<span className="block mt-1 text-(--ds-text-2) text-(length:--ds-text-caption) [overflow-wrap:anywhere]">
					To check in a terminal on that machine, run{" "}
					<code>tmux attach -t {launch.session}</code>
				</span>
			)}
		</>
	);
});
