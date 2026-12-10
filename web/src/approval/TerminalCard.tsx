/**
 * A prompt only the agent's own terminal can answer (needs-you reason
 * `terminal`), shown where the prompt card would be: never answerable here.
 * When the app relayed it but its time ran out, the details are that
 * prompt's (the exact command, hidden characters marked); otherwise the
 * harness's own line ("permission prompt"). One line says why the app can't
 * answer it.
 */
import { CopyIcon, SquareTerminalIcon } from "lucide-react";
import type { AttentionItem } from "../api/types.ts";
import { showToast } from "../lib/store.ts";
import { ApprovalDetails, Marked } from "./ApprovalDetails.tsx";
import { ToolInput } from "./ToolInput.tsx";
import {
	terminalAttachCommand,
	terminalTitle,
	terminalWaitingFor,
	terminalWhy,
} from "./terminal.ts";

async function copy(text: string) {
	try {
		await navigator.clipboard.writeText(text);
		showToast("Copied command");
	} catch {
		showToast("Couldn't copy the command", "warn");
	}
}

export default function TerminalCard({
	item,
	mobile,
}: {
	item: AttentionItem;
	mobile: boolean;
}) {
	const a = item.agent;
	const ap = item.terminal?.approval;
	const why = terminalWhy(item);
	const waiting = terminalWaitingFor(item);
	const command =
		ap && typeof ap.input.command === "string" ? ap.input.command : null;
	const title = terminalTitle(a.machine);
	const attach = terminalAttachCommand(a);
	return (
		<div
			className={`prompt-inline${mobile ? " prompt-inline--phone" : ""}`}
			data-terminal-card=""
		>
			<article
				className="approval-card terminal-card"
				aria-label={`${title}: ${a.name}`}
			>
				<header>
					<SquareTerminalIcon size={16} aria-hidden="true" />
					<strong>{title}</strong>
				</header>
				{why && <p className="-mt-1 mb-3 text-[var(--d-fg-2)]">{why}</p>}
				{ap ? (
					<ApprovalDetails
						approval={ap}
						agent={a}
						variant={mobile ? "phone" : "desktop"}
						showRules={false}
						readOnly
					/>
				) : item.terminal?.commands?.length ? (
					<div className="ds-approval flex flex-col gap-[var(--ds-space-3)] font-sans text-[length:var(--ds-text-body)] leading-[var(--ds-text-body-lh)] text-[var(--ds-text)] min-w-0">
						{a.cwd && (
							<p className="text-[var(--d-fg)]">
								Session folder{" "}
								<code>
									<Marked text={a.cwd} />
								</code>
							</p>
						)}
						{item.terminal.commands.map((command, index) => (
							<ToolInput key={index} tool="Bash" input={{ command }} />
						))}
					</div>
				) : (
					<p className="text-[var(--d-fg)]">
						{a.name} is waiting in its terminal
						{waiting ? `: ${waiting}` : ""}.
					</p>
				)}
				{(attach || command) && (
					<div className="flex flex-wrap gap-2 mt-3 [&_.btn]:inline-flex [&_.btn]:items-center [&_.btn]:gap-1.5">
						{attach && (
							<button
								type="button"
								className="btn"
								onClick={() => void copy(attach)}
							>
								<CopyIcon size={14} aria-hidden="true" /> Copy tmux attach
								command
							</button>
						)}
						{command && (
							<button
								type="button"
								className="btn"
								onClick={() => void copy(command)}
							>
								<CopyIcon size={14} aria-hidden="true" /> Copy command
							</button>
						)}
					</div>
				)}
			</article>
		</div>
	);
}
