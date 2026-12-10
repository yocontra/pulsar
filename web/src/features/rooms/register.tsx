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

const offered = () => can("rooms");
const open = () => navigate({ view: "page", name: "rooms" });

registerPage({ name: "rooms", desktop: RoomsDesktop, phone: RoomsPhone });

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
		if (e.key.toLowerCase() !== "r") return;
		if (!offered()) return;
		if (document.querySelector('.d-pop, .d-menu, [role="dialog"]')) return;
		e.preventDefault();
		open();
	});
