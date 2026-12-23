import type { AgentRow } from "../../api/types.ts";
import { lazy } from "../../lib/lazy.tsx";
import { registerSlot } from "../../lib/registry.tsx";

const Share = lazy<{ agent: AgentRow }>(
	() => import("./Sharing.tsx"),
	() => <></>,
);

registerSlot("session.header", {
	id: "sharing",
	only: "desktop",
	component: ({ agent }) => <Share key={agent.id} agent={agent} />,
});
