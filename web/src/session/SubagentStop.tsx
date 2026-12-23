import { SquareIcon } from "lucide-react";
import { useEffect, useState } from "react";
import type { SubagentRow } from "../api/types.ts";
import { StopConfirm } from "../components/desktop/StopConfirm.tsx";
import { useStopping } from "../data/index.ts";
import { route } from "../lib/router.ts";
import { observer } from "../lib/signals.ts";
import { can } from "../lib/store.ts";

export const SubagentStop = observer(function SubagentStop({
	sub,
	mobile = false,
}: {
	sub: SubagentRow;
	mobile?: boolean;
}) {
	const [target, setTarget] = useState<SubagentRow | null>(null);
	const stopping = useStopping(sub.id);
	const current = route.value;
	const available =
		can("stop") &&
		sub.canStop &&
		current.view === "subagent" &&
		current.id === sub.id;
	const confirming = available && target?.id === sub.id ? target : null;
	useEffect(() => {
		if (!confirming) setTarget(null);
	}, [confirming]);
	useEffect(() => {
		if (!mobile || !confirming) return;
		const abort = new AbortController();
		void import("../components/confirm-stop.ts").then(
			async ({ confirmStop }) => {
				await confirmStop(confirming, abort.signal);
				if (!abort.signal.aborted) setTarget(null);
			},
		);
		return () => abort.abort();
	}, [mobile, confirming]);
	if (!available) return null;
	const label = stopping ? "Stopping…" : `Stop ${sub.name}`;
	return (
		<>
			<button
				type="button"
				className="sub-stop"
				title={label}
				aria-label={label}
				disabled={stopping}
				onClick={() => setTarget(sub)}
			>
				<SquareIcon size={15} aria-hidden="true" />
			</button>
			{!mobile && confirming && (
				<StopConfirm
					agent={confirming}
					onClose={() =>
						setTarget((open) => (open === confirming ? null : open))
					}
				/>
			)}
		</>
	);
});
