import { Popover } from "radix-ui";
import { useState } from "react";
import type { AgentRow } from "../../api/types.ts";
import { observer } from "../../base/signals.ts";
import { useChangesPeek } from "../../changes/data.ts";
import { IssueCard, issueMark, useAsked, useIssue } from "./IssueCard.tsx";
import "./issues.css";

type Props = { agent: AgentRow; mobile: boolean; number: string };

function IssueDesktop({ agent, number }: Props) {
	const [open, setOpen] = useState(false);
	useAsked(agent.id, () => setOpen(true));
	// Not enabled here: the chip only reads what the open card has loaded.
	const mark = issueMark(useIssue(agent.id, number, false).data?.issue);
	if (!useChangesPeek(agent.id).data?.available) return null;
	const label = `Issue #${number}${mark.state ? ` (${mark.state})` : ""}`;
	return (
		<Popover.Root open={open} onOpenChange={setOpen}>
			<Popover.Trigger asChild>
				<button
					type="button"
					className="ds-btn is-sm i-chip"
					aria-label={`Issue #${number}`}
					title={label}
				>
					<mark.Icon aria-hidden="true" className={mark.tone} />#{number}
				</button>
			</Popover.Trigger>
			<Popover.Portal>
				<Popover.Content
					className="i-pop z-60 w-[min(440px,calc(100vw-32px))] max-h-[min(560px,calc(100vh-120px))] overflow-y-auto p-3.5 border border-border rounded-[var(--ds-radius-lg)] bg-card shadow-[var(--ds-shadow-lg)] outline-none"
					align="end"
					sideOffset={6}
					aria-label={`Issue #${number}`}
				>
					{open && (
						<IssueCard
							agent={agent}
							number={number}
							mobile={false}
							onClose={() => setOpen(false)}
						/>
					)}
				</Popover.Content>
			</Popover.Portal>
		</Popover.Root>
	);
}

export default observer(IssueDesktop);
