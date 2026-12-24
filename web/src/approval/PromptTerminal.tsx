import { lazy, Suspense, useState } from "react";
import type { AttentionItem } from "../api/types.ts";

const Terminal = lazy(() => import("../terminal/TerminalDrawer.tsx"));

export function PromptTerminal({ agent }: { agent: AttentionItem["agent"] }) {
	const [open, setOpen] = useState(false);
	if (agent.archived || agent.state === "offline") return null;

	const canAttach = Boolean(
		agent.tmux && agent.pid && agent.pid > 1 && Number.isSafeInteger(agent.pid),
	);
	if (!canAttach)
		return (
			<p className="m-0 text-xs text-[var(--ds-text-3)]">
				This session runs outside tmux on {agent.machine}, so Pulsar can&apos;t
				type into its terminal.
			</p>
		);

	if (open) {
		return (
			<Suspense fallback={<p>Opening the terminal…</p>}>
				<Terminal
					key={agent.id}
					agentId={agent.id}
					mode="attach"
					nonce={0}
					expectedPid={agent.pid ?? undefined}
					onClose={() => setOpen(false)}
				/>
			</Suspense>
		);
	}

	return (
		<button
			type="button"
			className="ds-btn min-h-11"
			onClick={() => setOpen(true)}
		>
			Answer in terminal
		</button>
	);
}
