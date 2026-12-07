import { lazy } from "../../lib/lazy.tsx";
import {
	registerPage,
	registerSlot,
	type SlotProps,
} from "../../lib/registry.tsx";
import { observer } from "../../lib/signals.ts";
import { can } from "../../lib/store.ts";

registerPage({
	name: "handoff",
	desktop: lazy(() => import("./Handoff.tsx")),
	phone: lazy(() =>
		import("./Handoff.tsx").then((module) => ({
			default: module.HandoffPhone,
		})),
	),
});

const none = () => <></>;
const LimitNudge = lazy<{ agentId: string; busy: boolean; mobile: boolean }>(
	() => import("./LimitNudge.tsx"),
	none,
);

/** Offers a handoff when the session's harness hit a plan limit (LimitNudge.tsx). */
registerSlot("session.header", {
	id: "limit-nudge",
	component: observer(({ agent, mobile }: SlotProps["session.header"]) =>
		can("send") &&
		can("usage") &&
		agent.hasTranscript &&
		agent.sessionFrom !== "folder" &&
		!agent.id.includes("/sub:") ? (
			<LimitNudge
				agentId={agent.id}
				busy={agent.state === "busy"}
				mobile={mobile}
			/>
		) : null,
	),
});
