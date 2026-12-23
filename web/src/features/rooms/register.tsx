import { lazy, PageWait } from "../../lib/lazy.tsx";
import {
	type PageProps,
	registerCommand,
	registerDualPage,
	registerSettingsSection,
} from "../../lib/registry.tsx";
import { navigate } from "../../lib/router.ts";
import { can } from "../../lib/store.ts";

registerDualPage(
	"rooms",
	() => import("./RoomsDesktop.tsx"),
	() => import("./RoomsPhone.tsx"),
);
registerDualPage(
	"flightdeck",
	() =>
		import("./FlightDeckBody.tsx").then((m) => ({
			default: m.FlightDeckDesktop,
		})),
	() =>
		Promise.all([
			import("../../mobile-ui/PageShell.tsx"),
			import("./FlightDeckBody.tsx"),
		]).then(([{ PageShell }, { FlightDeckBody, parseFlightDeckTab }]) => ({
			default: ({ params }: PageProps) => (
				<PageShell
					title={
						parseFlightDeckTab(params?.tab) === "schedules" ||
						params?.tab === "workflows"
							? "Automations"
							: "Tasks"
					}
					route={{ view: "page", name: "flightdeck", params }}
					testId="flightdeck-phone"
				>
					<FlightDeckBody
						key={JSON.stringify(params)}
						group={params?.group}
						initialTab={parseFlightDeckTab(params?.tab)}
						mobile
					/>
				</PageShell>
			),
		})),
);

const offered = () => can("rooms");
const offeredLanes = () => can("lanes");
const open = () => navigate({ view: "page", name: "rooms" });
const openFlightDeck = () => navigate({ view: "page", name: "flightdeck" });

const Automations = lazy<{ mobile?: boolean }>(
	() =>
		import("./FlightDeckBody.tsx").then(({ FlightDeckBody }) => ({
			default: ({ mobile }) => (
				<FlightDeckBody initialTab="schedules" mobile={mobile} />
			),
		})),
	PageWait,
);
registerSettingsSection({
	id: "automations",
	title: "Automations",
	when: offeredLanes,
	desktop: () => <Automations />,
	phone: () => <Automations mobile />,
});
registerCommand({
	id: "automations.open",
	label: "Automations",
	group: "Go to",
	keywords: ["schedule", "cron", "heartbeat", "workflow"],
	when: offeredLanes,
	run: () =>
		navigate({
			view: "page",
			name: "flightdeck",
			params: { tab: "schedules" },
		}),
});
registerCommand({
	id: "flightdeck.open",
	label: "Tasks",
	group: "Go to",
	keys: ["mod", "shift", "L"],
	keywords: ["lane", "flight deck"],
	when: offeredLanes,
	run: openFlightDeck,
});

registerCommand({
	id: "rooms.open",
	label: "Groups",
	group: "Go to",
	keys: ["mod", "shift", "R"],
	keywords: ["room", "swarm", "board", "committee", "advisor", "bus"],
	when: offered,
	run: open,
});

registerCommand({
	id: "rooms.advisor",
	label: "Request review",
	group: "Actions",
	keywords: [
		"committee",
		"panel",
		"advisor",
		"second opinion",
		"critique",
		"rooms",
	],
	when: offered,
	run: () =>
		navigate({
			view: "page",
			name: "rooms",
			params: { action: "advisor" },
		}),
});

if (typeof window !== "undefined")
	window.addEventListener("keydown", (e) => {
		if (!(e.metaKey || e.ctrlKey) || !e.shiftKey || e.altKey) return;
		const k = e.key.toLowerCase();
		if (document.querySelector('.d-pop, .d-menu, [role="dialog"]')) return;
		if (k === "r" && offered()) {
			e.preventDefault();
			open();
		} else if (k === "l" && offeredLanes()) {
			e.preventDefault();
			openFlightDeck();
		}
	});
