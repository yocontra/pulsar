import { useState } from "react";
import { SheetShell } from "../mobile/ui/SheetShell.tsx";
import AgentUsage from "./AgentUsage.tsx";

export default function SessionUsageSheet({
	agentId,
	onClose,
}: {
	agentId: string;
	onClose: () => void;
}) {
	const [open, setOpen] = useState(true);
	return (
		<SheetShell
			open={open}
			onClose={() => setOpen(false)}
			onClosed={onClose}
			title="Session usage by model"
			testId="session-usage-sheet"
			scrollBody
		>
			<div className="usage-cost-breakdown p-3 text-[length:var(--ds-text-caption)] [&_.usage-agent]:flex [&_.usage-agent]:flex-wrap [&_.usage-agent]:whitespace-normal [&_:is(td,th)]:px-[3px]">
				<AgentUsage agentId={agentId} expanded />
			</div>
		</SheetShell>
	);
}
