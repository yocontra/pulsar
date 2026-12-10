/**
 * Rooms & Swarm Boards (features/rooms): shared bus rooms (`room:<slug>`),
 * swarm boards, read-only committees, and contrasting-harness advisors.
 * Metadata and lazy chunks only (this file loads at start).
 */
import { MessagesSquareIcon } from "lucide-react";
import { lazy } from "../../lib/lazy.tsx";
import {
	type PageProps,
	registerCommand,
	registerPage,
	registerSlot,
	type SlotProps,
} from "../../lib/registry.tsx";
import { navigate } from "../../lib/router.ts";
import { observer } from "../../lib/signals.ts";
import { can } from "../../lib/store.ts";

const RoomsDesktop = lazy<PageProps>(() =>
	import("./RoomsPages.tsx").then((m) => ({
		default: m.RoomsDesktop,
	})),
);
const RoomsPhone = lazy<PageProps>(() =>
	import("./RoomsPages.tsx").then((m) => ({
		default: m.RoomsPhone,
	})),
);
const FlightDeckDesktop = lazy<PageProps>(() =>
	import("./FlightDeckPages.tsx").then((m) => ({
		default: m.FlightDeckDesktop,
	})),
);
const FlightDeckPhone = lazy<PageProps>(() =>
	import("./FlightDeckPages.tsx").then((m) => ({
		default: m.FlightDeckPhone,
	})),
);

const offered = () => can("rooms");
const offeredLanes = () => can("lanes");
const open = () => navigate({ view: "page", name: "rooms" });
const openFlightDeck = () => navigate({ view: "page", name: "flightdeck" });

registerPage({ name: "rooms", desktop: RoomsDesktop, phone: RoomsPhone });
registerPage({
	name: "flightdeck",
	desktop: FlightDeckDesktop,
	phone: FlightDeckPhone,
});

registerSlot("sidebar.header", {
	id: "rooms",
	only: "desktop",
	component: observer(({ mobile }: SlotProps["sidebar.header"]) => {
		if (!offered() || mobile) return null;
		return (
			<button
				type="button"
				className="d-btn ghost sm icon"
				aria-label="Rooms"
				title="Rooms & Swarm Boards (⌘⇧R)"
				onMouseEnter={() => void RoomsDesktop.preload()}
				onClick={open}
			>
				<MessagesSquareIcon aria-hidden="true" />
			</button>
		);
	}),
});

registerSlot("sidebar.header", {
	id: "flightdeck",
	only: "desktop",
	component: observer(({ mobile }: SlotProps["sidebar.header"]) => {
		if (!offeredLanes() || mobile) return null;
		return (
			<button
				type="button"
				className="d-btn ghost sm icon"
				aria-label="Flight Deck"
				title="Flight Deck: Lanes & Schedules (⌘⇧L)"
				onMouseEnter={() => void FlightDeckDesktop.preload()}
				onClick={openFlightDeck}
			>
				<svg
					width="16"
					height="16"
					viewBox="0 0 16 16"
					fill="none"
					stroke="currentColor"
					strokeWidth="1.5"
					strokeLinecap="round"
					aria-hidden="true"
				>
					<path d="M3 4h10M3 8h7M3 12h10" />
				</svg>
			</button>
		);
	}),
});

registerCommand({
	id: "flightdeck.open",
	label: "Flight Deck (Lanes & Schedules)",
	group: "Go to",
	keys: ["mod", "shift", "L"],
	keywords: ["lane", "schedule", "cron", "heartbeat", "workflow", "flight"],
	when: offeredLanes,
	run: openFlightDeck,
});

registerCommand({
	id: "rooms.open",
	label: "Rooms & Swarm Boards",
	group: "Go to",
	keys: ["mod", "shift", "R"],
	keywords: ["room", "swarm", "board", "committee", "advisor", "bus"],
	when: offered,
	run: open,
});

registerCommand({
	id: "rooms.committee",
	label: "Start Committee Debate",
	group: "Actions",
	keywords: ["committee", "debate", "panel", "consensus", "rooms"],
	when: offered,
	run: () =>
		navigate({
			view: "page",
			name: "rooms",
			params: { action: "committee" },
		}),
});

registerCommand({
	id: "rooms.advisor",
	label: "Ask Read-Only Advisor",
	group: "Actions",
	keywords: ["advisor", "second opinion", "critique", "rooms"],
	when: offered,
	run: () =>
		navigate({
			view: "page",
			name: "rooms",
			params: { action: "advisor" },
		}),
});

// mod+shift+R opens Rooms & Swarm Boards from anywhere (except open dialogs/menus).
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
