import { BookmarkIcon, GitForkIcon, TerminalIcon } from "lucide-react";
import { type ComponentProps, useEffect, useState } from "react";
import type { AgentRow } from "../../api/types.ts";
import { Layer } from "../../components/desktop/Layer.tsx";
import { lazy } from "../../lib/lazy.tsx";
import type { SheetShell as SheetShellType } from "../../mobile/ui/SheetShell.tsx";
import { RoomConsultStrip } from "../rooms/RoomConsultStrip.tsx";
import { CheckpointsBody } from "./CheckpointsModal.tsx";
import { ForkBody } from "./ForkModal.tsx";
import { ScriptsBody } from "./ScriptsModal.tsx";
import "./control.css";

export { ArchivedTreeSection } from "./ArchiveTray.tsx";
export { toggleAgentArchive } from "./api.ts";
export { ControlSettings } from "./ControlSettings.tsx";

const MobileSheetShell = lazy<ComponentProps<typeof SheetShellType>>(() =>
	import("../../mobile/ui/SheetShell.tsx").then((m) => ({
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

	const title =
		activeMode === "scripts"
			? `Scripts · ${agent.name}`
			: activeMode === "checkpoints"
				? `Checkpoints · ${agent.name}`
				: `Fork · ${agent.name}`;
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
						{activeMode === "scripts" ? (
							<TerminalIcon className="size-4" aria-hidden="true" />
						) : activeMode === "checkpoints" ? (
							<BookmarkIcon className="size-4" aria-hidden="true" />
						) : (
							<GitForkIcon className="size-4" aria-hidden="true" />
						)}
						{activeMode === "scripts"
							? "Scripts"
							: activeMode === "checkpoints"
								? "Checkpoints"
								: "Fork Agent"}
					</span>
				}
				detents={[0, 0.78, 1]}
				initial={0.78}
				scrollBody
				testId={`control-${activeMode}-sheet`}
			>
				<div className="px-4 pt-3 pb-5">
					{body}
					<RoomConsultStrip agent={agent} mobile onClose={onClose} />
				</div>
			</MobileSheetShell>
		);
	}

	return (
		<Layer
			title={title}
			onClose={onClose}
			className="w-[min(560px,calc(100vw-32px))] max-h-[min(82vh,720px)] flex flex-col"
			initialFocus={() => {}}
		>
			<div className="flex-1 min-h-0 overflow-y-auto px-4 pt-3 pb-4">
				{body}
				<RoomConsultStrip agent={agent} onClose={onClose} />
			</div>
		</Layer>
	);
}
