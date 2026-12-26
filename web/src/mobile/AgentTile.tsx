import { memo } from "react";
import type { AgentRow } from "../api/types.ts";
import { observer } from "../base/signals.ts";
import { harnessKey, harnessName } from "../ds/ui/agent-avatar.tsx";
import { activityLine, age } from "../lib/format.ts";
import { navigate } from "../lib/router.ts";
import { now } from "../mobile-ui/clock.ts";
import { AgentEmblem } from "./AgentEmblem.tsx";
import { emblemCss, moodOf } from "./emblem.ts";
import { useLongPress } from "./longpress.ts";

const actions = () => import("./actions.ts");
const agentMenu = (a: AgentRow) => void actions().then((m) => m.agentMenu(a));

const TileAge = observer(function TileAge({ ts }: { ts: number }) {
	return <span>{age(ts, now.value)}</span>;
});

function stateWord(a: AgentRow): string {
	if (a.archived || a.softArchived) return "Closed";
	switch (a.state) {
		case "needs-you":
			return "Needs you";
		case "busy":
			return "Working";
		case "idle":
			return "Done";
		default:
			return "Offline";
	}
}

function previewLine(a: AgentRow): string {
	if (a.state === "needs-you" && a.needsYou?.detail) return a.needsYou.detail;
	return activityLine(a, false);
}

export const AgentTile = memo(function AgentTile({
	agent,
	showMachine,
	onSelect,
}: {
	agent: AgentRow;
	showMachine: boolean;
	onSelect?: (agent: AgentRow) => void;
}) {
	const mood = moodOf(agent);
	const need = mood === "waiting";
	const old = mood === "asleep";
	const hue = emblemCss(agent.id);
	const hk = harnessKey(agent.harness);
	const prog = agent.taskProgress;
	const pct =
		prog && prog.total > 0
			? Math.min(100, Math.round((prog.done / prog.total) * 100))
			: null;
	const lp = useLongPress(() => agentMenu(agent));
	const place = [agent.project, showMachine ? agent.machine : null]
		.filter(Boolean)
		.join(" @ ");
	const label = previewLine(agent);

	return (
		<button
			type="button"
			className={`cw-tile${need ? " is-need" : ""}${old ? " is-old" : ""}`}
			style={{ "--tile-hue": hue } as React.CSSProperties}
			data-agent={agent.id}
			data-testid="wall-tile"
			aria-label={`${agent.name}, ${stateWord(agent)}${label ? `, ${label}` : ""}`}
			onClick={() =>
				onSelect ? onSelect(agent) : navigate({ view: "agent", id: agent.id })
			}
			{...lp}
		>
			<span className="cw-tile-top">
				<AgentEmblem id={agent.id} mood={mood} size="md" />
				<span className="cw-tile-meta">
					{need && <span className="cw-dot" aria-hidden="true" />}
					<TileAge ts={agent.lastSeen} />
				</span>
			</span>
			<span className="cw-tile-name">{agent.name}</span>
			<span className="cw-tile-sub">
				<span className="cw-harness" style={{ color: `var(--ds-h-${hk}-fg)` }}>
					{harnessName(agent.harness)}
				</span>
				{place ? ` · ${place}` : ""}
			</span>
			<span className="cw-tile-state-row">
				<span className={`cw-tile-state${need ? " is-need" : ""}`}>
					{stateWord(agent)}
				</span>
				{prog && prog.total > 0 ? (
					<span className="cw-tile-count">
						{prog.done}/{prog.total}
					</span>
				) : agent.subagents && agent.subagents.running > 0 ? (
					<span className="cw-tile-count">{agent.subagents.running} sub</span>
				) : null}
			</span>
			{pct !== null && (
				<span className="cw-prog" aria-hidden="true">
					<i style={{ width: `${pct}%` }} />
				</span>
			)}
			<span className="cw-tile-line">{label || "Ready"}</span>
		</button>
	);
});
