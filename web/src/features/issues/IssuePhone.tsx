import { useState } from "react";
import type { AgentRow } from "../../api/types.ts";
import { observer } from "../../base/signals.ts";
import { useChangesPeek } from "../../changes/data.ts";
import { SheetShell } from "../../mobile-ui/SheetShell.tsx";
import { IssueCard, useAsked, useIssue } from "./IssueCard.tsx";
import "./issues.css";

type Props = { agent: AgentRow; mobile: boolean; number: string };

function IssuePhone({ agent, number }: Props) {
	const [open, setOpen] = useState(false);
	const [mounted, setMounted] = useState(false);
	const show = () => {
		setMounted(true);
		setOpen(true);
	};
	useAsked(agent.id, show);
	// The same reference as the card: a Linear or Jira key when there is one.
	const key = useIssue(agent.id, number, false).data?.issue?.key;
	if (!useChangesPeek(agent.id).data?.available) return null;
	return mounted ? (
		<SheetShell
			open={open}
			onClose={() => setOpen(false)}
			onClosed={() => setMounted(false)}
			title={key ? `Issue ${key}` : `Issue #${number}`}
			detents={[0, 0.7, 1]}
			initial={0.7}
			className="i-modal"
			testId="issue-sheet"
		>
			<div className="p-sheet-pad">
				<IssueCard
					agent={agent}
					number={number}
					mobile
					onClose={() => setOpen(false)}
				/>
			</div>
		</SheetShell>
	) : null;
}

export default observer(IssuePhone);
