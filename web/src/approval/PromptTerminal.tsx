import { lazy, Suspense, useState } from "react";
import type { AttentionItem } from "../api/types.ts";

const Terminal = lazy(() => import("../features/terminal/TerminalDrawer.tsx"));

export function PromptTerminal({ agent }: { agent: AttentionItem["agent"] }) {
	const [open, setOpen] = useState(false);
	if (agent.archived || agent.state === "offline") return null;

	const canAttach = Boolean(
		agent.tmux && agent.pid && agent.pid > 1 && Number.isSafeInteger(agent.pid),
	);
	const canShell = Boolean(agent.cwd);
	if (!canAttach && !canShell) return null;

	if (open) {
		return (
			<Suspense fallback={<p>Connecting to terminal…</p>}>
				<Terminal
					key={agent.id}
					agentId={agent.id}
					mode={canAttach ? "attach" : "shell"}
					nonce={0}
					{...(canAttach && agent.pid ? { expectedPid: agent.pid } : {})}
					onClose={() => setOpen(false)}
				/>
			</Suspense>
		);
	}

	if (canAttach) {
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

	return (
		<div className="flex flex-col items-start gap-2">
			<p className="m-0 text-xs text-[var(--ds-text-3)]">
				This agent isn&apos;t in tmux, so its local prompt must be answered on{" "}
				{agent.machine}.
			</p>
			<button
				type="button"
				className="ds-btn min-h-11"
				onClick={() => setOpen(true)}
			>
				Open workspace shell
			</button>
		</div>
	);
}
