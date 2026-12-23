import { SquarePenIcon } from "lucide-react";
import { lazy as reactLazy } from "react";
import { observer } from "../../base/signals.ts";
import { openDraft } from "../../lib/draft-seed.ts";
import { lazy } from "../../lib/lazy.tsx";
import {
	registerCommand,
	registerDualPage,
	registerPaletteProvider,
	registerSlot,
} from "../../lib/registry.tsx";
import { can } from "../../lib/store.ts";

const none = () => <></>;
const PhoneButton = lazy(() => import("./PhoneButton.tsx"), none);
const PhoneFab = lazy(() => import("./PhoneFab.tsx"), none);

function NewAgentButtonImpl({ mobile }: { mobile: boolean }) {
	if (!can("launch")) return null;
	if (mobile) return <PhoneButton />;
	return (
		<button
			type="button"
			className="ds-btn is-ghost is-sm is-icon"
			aria-label="New agent"
			title="New agent"
			onClick={() => openDraft()}
		>
			<SquarePenIcon />
		</button>
	);
}

registerSlot("sidebar.header", {
	id: "launch.new",
	component: observer(NewAgentButtonImpl),
});

registerSlot("home.fab", {
	id: "launch.new",
	component: observer(() => (can("launch") ? <PhoneFab /> : null)),
});

registerSlot("session.resume", {
	id: "launch.resume",
	component: reactLazy(() => import("./ResumeSession.tsx")),
});

registerDualPage(
	"new",
	() => import("./DraftDesktop.tsx"),
	() => import("./DraftPhone.tsx"),
);

registerCommand({
	id: "launch.new",
	label: "New agent",
	keys: ["mod", "alt", "N"],
	keywords: ["start", "launch", "spawn", "create"],
	when: () => can("launch"),
	run: () => openDraft(),
});

registerPaletteProvider({
	id: "launch.in",
	group: "New agent in…",
	search: async (q, signal) => {
		if (!can("launch")) return [];
		const m = await import("./provider.tsx");
		return m.searchProjects(q, signal);
	},
});

if (typeof window !== "undefined")
	window.addEventListener("keydown", (e) => {
		if (
			(e.metaKey || e.ctrlKey) &&
			e.altKey &&
			!e.shiftKey &&
			e.code === "KeyN" &&
			!e.isComposing &&
			can("launch")
		) {
			e.preventDefault();
			openDraft();
		}
	});
