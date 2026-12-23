import type { ComponentProps } from "react";
import type { AgentRow } from "../../api/types.ts";
import { Layer } from "../../ds/Layer.tsx";
import { lazy, PageWait } from "../../lib/lazy.tsx";
import { navigate } from "../../lib/router.ts";
import type { SheetShell } from "../../mobile/ui/SheetShell.tsx";
import { RoomModalBody } from "./RoomModals.tsx";

const Sheet = lazy<ComponentProps<typeof SheetShell>>(
	() =>
		import("../../mobile/ui/SheetShell.tsx").then((m) => ({
			default: m.SheetShell,
		})),
	PageWait,
);
export default function SelectedGroup({
	agents,
	close,
	mobile,
}: {
	agents: AgentRow[];
	close: () => void;
	mobile: boolean;
}) {
	const body = (
		<RoomModalBody
			mode="create"
			mobile={mobile}
			agents={agents}
			initialMembers={agents.map((a) => a.id)}
			onClose={close}
			onCreated={(slug) => {
				close();
				navigate({ view: "page", name: "rooms", arg: slug });
			}}
		/>
	);
	return mobile ? (
		<Sheet open title="New group" onClose={close} scrollBody>
			<div className="p-4">{body}</div>
		</Sheet>
	) : (
		<Layer title="New group" onClose={close} className="ctrl-layer">
			<div className="ctrl-scroll">{body}</div>
		</Layer>
	);
}
