import { memo } from "react";
import type { AgentRow } from "../api/types.ts";
import { observer } from "../base/signals.ts";
import { age } from "../lib/format.ts";
import { navigate } from "../lib/router.ts";
import { now } from "../mobile-ui/clock.ts";
import { emblemCss, moodOf } from "./emblem.ts";
import { useLongPress } from "./longpress.ts";
import { TileContent, tileLabel } from "./wall.tsx";

const actions = () => import("./actions.ts");
const agentMenu = (a: AgentRow) => void actions().then((m) => m.agentMenu(a));

const TileAge = observer(function TileAge({ ts }: { ts: number }) {
	return <span>{age(ts, now.value)}</span>;
});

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
	const lp = useLongPress(() => agentMenu(agent));
	return (
		<button
			type="button"
			className={`cw-tile${need ? " is-need" : ""}${old ? " is-old" : ""}`}
			style={{ "--tile-hue": hue } as React.CSSProperties}
			data-agent={agent.id}
			data-testid="wall-tile"
			aria-label={tileLabel(agent)}
			onClick={() =>
				onSelect ? onSelect(agent) : navigate({ view: "agent", id: agent.id })
			}
			{...lp}
		>
			<TileContent
				agent={agent}
				showMachine={showMachine}
				age={<TileAge ts={agent.lastSeen} />}
			/>
		</button>
	);
});
