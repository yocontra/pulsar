import type { AgentRow, SubagentRow } from "../api/types.ts";
import { useStopping } from "../data/index.ts";
import { Layer } from "../ds/Layer.tsx";
import { runStop } from "./confirm-stop.ts";

export function StopConfirm({
	agent,
	onClose,
}: {
	agent: AgentRow | SubagentRow;
	onClose: () => void;
}) {
	const stopping = useStopping(agent.id);
	const stop = async () => {
		await runStop(agent);
		onClose();
	};
	return (
		<Layer
			title="Confirm stop"
			hideTitle
			role="alertdialog"
			onClose={onClose}
			dismissable={!stopping}
			className="d-confirm stop-confirm"
			initialFocus={() => {}}
		>
			<div className="d-confirm-body">
				<h2>Stop {agent.name}?</h2>
				<p>Stop the current turn and keep the session open.</p>
			</div>
			<div className="d-pop-foot">
				<button type="button" className="ds-btn" onClick={onClose}>
					Cancel
				</button>
				<button
					type="button"
					className="ds-btn is-danger-fill"
					disabled={stopping}
					onClick={stop}
				>
					{stopping ? "Stopping…" : "Stop this turn"}
				</button>
			</div>
		</Layer>
	);
}
