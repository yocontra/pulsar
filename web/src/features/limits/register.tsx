import { observer } from "../../base/signals.ts";
import { lazy, PageWait } from "../../lib/lazy.tsx";
import {
	registerSettingsSection,
	registerSlot,
	type SlotProps,
} from "../../lib/registry.tsx";
import { can } from "../../lib/store.ts";

const none = () => <></>;
const LimitChip = lazy<{ agentId: string; mobile: boolean; handoff: boolean }>(
	() => import("./LimitChip.tsx"),
	none,
);
const Desktop = lazy<object>(
	() => import("./Section.tsx").then((m) => ({ default: m.DesktopSection })),
	PageWait,
);
const Phone = lazy<object>(
	() => import("./PhoneSection.tsx").then((m) => ({ default: m.PhoneSection })),
	PageWait,
);

registerSlot("session.header", {
	id: "limits",
	component: observer(({ agent, mobile }: SlotProps["session.header"]) =>
		can("usage") && !agent.id.includes("/sub:") ? (
			<LimitChip
				agentId={agent.id}
				mobile={mobile}
				handoff={
					can("send") &&
					agent.hasTranscript &&
					agent.sessionFrom !== "folder" &&
					agent.state !== "busy"
				}
			/>
		) : null,
	),
});

registerSettingsSection({
	id: "usage-limits",
	title: "Usage limits",
	when: () => can("usage"),
	desktop: () => <Desktop />,
	phone: () => <Phone />,
});

if (typeof window !== "undefined")
	setTimeout(() => {
		import("./toast.ts").then(
			(m) => m.start(),
			() => {},
		);
	}, 0);
