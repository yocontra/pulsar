import { ChartColumnIcon } from "lucide-react";
import { observer } from "../../base/signals.ts";
import { withKeys } from "../../ds/ui/kbd.tsx";
import { lazy } from "../../lib/lazy.tsx";
import {
	registerCommand,
	registerDualPage,
	registerSlot,
	type SlotProps,
} from "../../lib/registry.tsx";
import { navigate } from "../../lib/router.ts";
import { can } from "../../lib/store.ts";

const none = () => <></>;
const { desktop: UsageDesktop } = registerDualPage(
	"usage",
	() =>
		import("./UsageView.tsx").then((m) => ({
			default: m.UsageDesktop,
		})),
	() => import("./UsagePhone.tsx"),
);
const AgentUsage = lazy<{ agentId: string }>(
	() => import("../../usage/AgentUsage.tsx"),
	none,
);

const offered = () => can("usage");
const open = () => navigate({ view: "page", name: "usage" });

registerSlot("sidebar.header", {
	id: "usage",
	component: observer(({ mobile }: SlotProps["sidebar.header"]) => {
		if (!offered()) return null;
		if (mobile) return <PhoneUsage />;
		return (
			<button
				type="button"
				className="ds-btn is-ghost is-sm is-icon"
				aria-label="Usage"
				title={withKeys("Usage", ["mod", "u"])}
				onMouseEnter={() => void UsageDesktop.preload()}
				onClick={open}
			>
				<ChartColumnIcon />
			</button>
		);
	}),
});

registerSlot("session.header", {
	id: "usage",
	component: observer(({ agent, mobile }: SlotProps["session.header"]) =>
		!mobile && offered() && !agent.id.includes("/sub:") ? (
			<AgentUsage agentId={agent.id} />
		) : null,
	),
});

registerSlot("session.archive", {
	id: "usage",
	component: observer(({ agent }: SlotProps["session.archive"]) =>
		offered() ? <AgentUsage agentId={agent.id} /> : null,
	),
});

registerCommand({
	id: "usage.open",
	label: "Usage",
	group: "Go to",
	keys: ["mod", "U"],
	keywords: ["tokens", "cost", "spend", "price"],
	when: offered,
	run: open,
});

if (typeof window !== "undefined")
	window.addEventListener("keydown", (e) => {
		// The terminal takes Ctrl+U for the shell.
		if (e.defaultPrevented) return;
		if (!(e.metaKey || e.ctrlKey) || e.shiftKey || e.altKey) return;
		if (e.key !== "u" && e.key !== "U") return;
		if (!offered()) return;
		if (document.querySelector('.d-pop, .d-menu, [role="dialog"]')) return;
		e.preventDefault();
		open();
	});

const PhoneUsage = lazy<object>(
	() =>
		import("../../mobile-ui/ionic.ts").then(({ IonButton }) => ({
			default: () => (
				<IonButton data-testid="open-usage" aria-label="Usage" onClick={open}>
					<ChartColumnIcon />
				</IonButton>
			),
		})),
	none,
);
