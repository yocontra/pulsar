import { lazy, Suspense, useState } from "react";
import type { AttentionItem } from "../api/types.ts";

const Terminal = lazy(() => import("../features/terminal/TerminalDrawer.tsx"));

export function PromptTerminal({ agent }: { agent: AttentionItem["agent"] }) {
	const [open, setOpen] = useState(false);
	if (
		agent.archived ||
		agent.state === "offline" ||
		!agent.pid ||
		agent.pid <= 1 ||
		!Number.isSafeInteger(agent.pid)
	)
		return null;
	return open ? (
		<Suspense fallback={<p>Connecting to terminal…</p>}>
			<Terminal
				key={agent.id}
				agentId={agent.id}
				mode="attach"
				nonce={0}
				expectedPid={agent.pid}
				onClose={() => setOpen(false)}
			/>
		</Suspense>
	) : (
		<button
			type="button"
			className="btn min-h-11"
			onClick={() => setOpen(true)}
		>
			{agent.tmux ? "Answer in terminal" : "Find terminal"}
		</button>
	);
}
