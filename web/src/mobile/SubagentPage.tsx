/**
 * A subagent, pushed from its parent's page: the parent's name as the back
 * title, the subagent's name and state in the bar, its transcript and the
 * composer below (session/SubagentView.tsx).
 */
import { EllipsisIcon, FolderTreeIcon, SearchIcon } from "lucide-react";
import { useEffect, useRef, useState } from "react";
import type { SubagentRow } from "../api/types.ts";
import { ChangesButton } from "../changes/ChangesButton.tsx";
import { useSubagent } from "../data/index.ts";
import { AgentMark } from "../ds/index.ts";
import { openFind } from "../features/search/state.ts";
import { agentColor } from "../lib/agent-color.ts";
import { fileRoute } from "../lib/file-links.ts";
import { Slot } from "../lib/registry.tsx";
import { navigate } from "../lib/router.ts";
import { observer } from "../lib/signals.ts";
import { can } from "../lib/store.ts";
import { subagentStateWord } from "../lib/subagents.ts";
import { SubagentStop } from "../session/SubagentStop.tsx";
import { SubagentView } from "../session/SubagentView.tsx";
import { AgentBar, useUnderGlass } from "./AgentBar.tsx";
import { IonButton, IonContent } from "./ionic.ts";
import { isMaterial } from "./platform.ts";
import { Menu, type MenuItem } from "./ui/Menu.tsx";
import { useMessageMenu } from "./use-message-menu.ts";

const NARROW_SUB_BAR = "(max-width: 400px)";

function useMedia(q: string) {
	const [on, setOn] = useState(() => matchMedia(q).matches);
	useEffect(() => {
		const mq = matchMedia(q);
		const change = () => setOn(mq.matches);
		mq.addEventListener("change", change);
		return () => mq.removeEventListener("change", change);
	}, [q]);
	return on;
}

function SubagentMoreMenu({ sub }: { sub: SubagentRow }) {
	const [open, setOpen] = useState(false);
	const btn = useRef<HTMLIonButtonElement | null>(null);
	const items: MenuItem[] = [
		{
			label: "Find in Messages",
			icon: <SearchIcon className="size-5" aria-hidden="true" />,
			disabled: !can("search") || !sub.hasTranscript,
			onSelect: () => openFind(sub.id, "", null, btn.current),
		},
	];
	if (sub.cwd) {
		items.push({
			label: "Files",
			icon: <FolderTreeIcon className="size-5" aria-hidden="true" />,
			onSelect: () => navigate(fileRoute(sub.id, "")),
		});
	}
	return (
		<>
			<IonButton
				ref={btn}
				aria-label="More"
				aria-haspopup="menu"
				aria-expanded={open}
				onClick={() => setOpen(true)}
			>
				<EllipsisIcon aria-hidden="true" />
			</IonButton>
			<Menu
				open={open}
				onClose={() => setOpen(false)}
				target={btn}
				items={items}
				label={`${sub.name} actions`}
			/>
		</>
	);
}

function SubagentPageImpl({ id }: { id: string }) {
	const handlers = useMessageMenu(id);
	const sub = useSubagent(id).data;
	const compactActions = useMedia(NARROW_SUB_BAR);
	const content = useRef<HTMLIonContentElement | null>(null);
	useUnderGlass(content);
	return (
		<>
			<AgentBar
				route={{ view: "subagent", id }}
				name={sub?.name ?? "Subagent"}
				mark={<AgentMark color={sub ? agentColor(sub) : null} />}
				sub={
					sub && (
						<>
							{subagentStateWord(sub)}
							{sub.agentType ? ` · ${sub.agentType}` : ""}
							{sub.model ? ` · ${sub.model}` : ""}
						</>
					)
				}
				end={
					sub && (
						<>
							<Slot name="subagent.header" agent={sub} mobile />
							{sub.canReadChanges && <ChangesButton id={sub.id} />}
							{sub.canStop && <SubagentStop sub={sub} mobile />}
							{compactActions && <SubagentMoreMenu sub={sub} />}
						</>
					)
				}
				compactBack={false}
				className="p-sub-header"
			/>
			<IonContent
				ref={content}
				scrollY={false}
				fullscreen={!isMaterial}
				className="p-plain p-agent"
			>
				<div className="p-agent-body" {...handlers}>
					<SubagentView id={id} mobile bare />
				</div>
			</IonContent>
		</>
	);
}

export default observer(SubagentPageImpl);
