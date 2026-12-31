import { BookmarkIcon, GitForkIcon, TerminalIcon } from "lucide-react";
import { type ComponentProps, useEffect, useState } from "react";
import type { AgentRow } from "../../api/types.ts";
import { Layer } from "../../ds/Layer.tsx";
import { lazy } from "../../lib/lazy.tsx";
import type { SheetShell as SheetShellType } from "../../mobile-ui/SheetShell.tsx";

import { CheckpointsBody } from "./CheckpointsModal.tsx";
import { ForkBody } from "./ForkModal.tsx";
import { ScriptsBody } from "./ScriptsModal.tsx";
import "./control.css";

export { ArchivedTreeSection } from "./ArchiveTray.tsx";
export { toggleAgentArchive } from "./api.ts";
export { ControlSettings } from "./ControlSettings.tsx";

const MobileSheetShell = lazy<ComponentProps<typeof SheetShellType>>(() =>
	import("../../mobile-ui/SheetShell.tsx").then((m) => ({
		default: m.SheetShell,
	})),
);

export interface AgentControlPanelsProps {
	agent: AgentRow;
	mode: "scripts" | "fork" | "checkpoints";
	initialForkRef?: string;
	mobile?: boolean;
	onClose: () => void;
}

const MODES = {
	scripts: { name: "Scripts", heading: "Scripts", Icon: TerminalIcon },
	checkpoints: {
		name: "Checkpoints",
		heading: "Checkpoints",
		Icon: BookmarkIcon,
	},
	fork: { name: "Fork", heading: "Fork Agent", Icon: GitForkIcon },
};

export default function AgentControlPanels({
	agent,
	mode,
	initialForkRef,
	mobile = false,
	onClose,
}: AgentControlPanelsProps) {
	const [activeMode, setActiveMode] = useState(mode);
	const [forkRef, setForkRef] = useState<string | undefined>(initialForkRef);

	useEffect(() => {
		setActiveMode(mode);
	}, [mode]);

	useEffect(() => {
		setForkRef(initialForkRef);
	}, [initialForkRef]);

	const { name, heading, Icon } = MODES[activeMode];
	const body =
		activeMode === "scripts" ? (
			<ScriptsBody agent={agent} mobile={mobile} />
		) : activeMode === "checkpoints" ? (
			<CheckpointsBody
				agent={agent}
				mobile={mobile}
				onForkFrom={(cpId) => {
					setForkRef(cpId);
					setActiveMode("fork");
				}}
			/>
		) : (
			<ForkBody
				agent={agent}
				initialRef={forkRef}
				mobile={mobile}
				onClose={onClose}
			/>
		);

	if (mobile) {
		return (
			<MobileSheetShell
				open
				onClose={onClose}
				title={
					<span className="inline-flex items-center gap-1.5">
						<Icon className="size-4" aria-hidden="true" />
						{heading}
					</span>
				}
				detents={[0, 0.78, 1]}
				initial={0.78}
				scrollBody
				testId={`control-${activeMode}-sheet`}
			>
				<div className="px-4 pt-3 pb-5">{body}</div>
			</MobileSheetShell>
		);
	}

	return (
		<Layer
			title={`${name} · ${agent.name}`}
			onClose={onClose}
			className="w-[min(560px,calc(100vw-32px))] max-h-[min(82vh,720px)] flex flex-col"
			initialFocus={() => {}}
		>
			<div className="flex-1 min-h-0 overflow-y-auto px-4 pt-3 pb-4">
				{body}
			</div>
		</Layer>
	);
}
