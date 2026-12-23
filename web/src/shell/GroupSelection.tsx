import { useState } from "react";
import type { AgentRow } from "../api/types.ts";
import { observer } from "../base/signals.ts";
import { lazy, PageWait } from "../lib/lazy.tsx";
import { can } from "../lib/store.ts";

const Create = lazy<{ agents: AgentRow[]; close: () => void; mobile: boolean }>(
	() => import("../features/rooms/SelectedGroup.tsx"),
	PageWait,
);

export const GroupSelection = observer(function GroupSelection({
	agents,
	ids,
	mobile = false,
}: {
	agents?: AgentRow[];
	ids: string[];
	mobile?: boolean;
}) {
	const [selected, setSelected] = useState<AgentRow[]>();
	if (!can("rooms") || ids.length < 2) return null;
	if (selected)
		return (
			<Create
				agents={selected}
				close={() => setSelected(undefined)}
				mobile={mobile}
			/>
		);
	if (
		!agents ||
		agents.length !== ids.length ||
		agents.some(
			(a) => a.archived || a.state === "offline" || !ids.includes(a.id),
		)
	)
		return null;
	return (
		<button
			type="button"
			className="ds-btn is-sm"
			onClick={() => setSelected(agents)}
		>
			Start group
		</button>
	);
});
