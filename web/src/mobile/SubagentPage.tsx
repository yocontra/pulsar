import { EllipsisIcon, FolderTreeIcon, SearchIcon } from "lucide-react";
import { useRef, useState } from "react";
import type { SubagentRow } from "../api/types.ts";
import { observer } from "../base/signals.ts";
import { ChangesButton } from "../changes/ChangesButton.tsx";
import { useSubagent } from "../data/index.ts";
import { AgentMark } from "../ds/index.ts";
import { openFind } from "../features/search/state.ts";
import { agentColor } from "../lib/agent-color.ts";
import { fileRoute } from "../lib/file-links.ts";
import { Slot } from "../lib/registry.tsx";
import { navigate } from "../lib/router.ts";
import { can } from "../lib/store.ts";
import { subagentStateWord } from "../lib/subagents.ts";
import { useMedia } from "../lib/use-media.ts";
import { IonButton } from "../mobile-ui/ionic.ts";
import { Menu, type MenuItem } from "../mobile-ui/Menu.tsx";
import { SubagentStop } from "../session/SubagentStop.tsx";
import { SubagentView } from "../session/SubagentView.tsx";
import { AgentBar } from "./AgentBar.tsx";
import { emblemCss } from "./emblem.ts";
import { useMessageMenu } from "./use-message-menu.ts";

const NARROW_SUB_BAR = "(max-width: 400px)";

function SubagentMoreMenu({ sub }: { sub: SubagentRow }) {
	const [open, setOpen] = useState(false);
	const btn = useRef<HTMLIonButtonElement | null>(null);
	const items: MenuItem[] = [
		{
			label: "Find in messages",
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
			<div
				className="p-agent"
				style={{ "--tile-hue": emblemCss(id) } as React.CSSProperties}
				{...handlers}
			>
				<SubagentView id={id} mobile bare />
			</div>
		</>
	);
}

export default observer(SubagentPageImpl);
