/**
 * A subagent, pushed from its parent's page: the parent's name as the back
 * title, the subagent's name and state in the bar, its transcript and the
 * composer below (session/SubagentView.tsx).
 */
import { useRef } from "react";
import { ChangesButton } from "../changes/ChangesButton.tsx";
import { useSubagent } from "../data/index.ts";
import { AgentMark } from "../ds/index.ts";
import { agentColor } from "../lib/agent-color.ts";
import { Slot } from "../lib/registry.tsx";
import { observer } from "../lib/signals.ts";
import { subagentStateWord } from "../lib/subagents.ts";
import { SubagentStop } from "../session/SubagentStop.tsx";
import { SubagentView } from "../session/SubagentView.tsx";
import { AgentBar, useUnderGlass } from "./AgentBar.tsx";
import { IonContent } from "./ionic.ts";
import { isMaterial } from "./platform.ts";

import { useMessageMenu } from "./use-message-menu.ts";

function SubagentPageImpl({ id }: { id: string }) {
	const handlers = useMessageMenu(id);
	const sub = useSubagent(id).data;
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
