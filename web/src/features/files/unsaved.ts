import { confirmAction } from "../../lib/confirm.ts";
import { isLayerRoute } from "../../lib/layer-route.ts";
import { holdText } from "../../lib/leave.ts";
import { isPhoneShell } from "../../lib/platform.ts";
import { hrefFor, type Route, route } from "../../lib/router.ts";
import type { SplitState } from "../../lib/split-state.ts";
import { activePaneId } from "../../lib/splits.ts";

export const confirmDiscard = (names: string[]) =>
	confirmAction({
		title: "Discard your changes?",
		body:
			names.length === 1
				? `Your edits to ${names[0]} are not saved.`
				: `Your edits to ${names.length} files are not saved.`,
		confirmLabel: "Discard changes",
		cancelLabel: "Keep editing",
		destructive: true,
	});

/** The panes are drawn in another place when this changes, and start again. */
const drawnAs = (s: SplitState) =>
	s.panes.length < 2
		? "one page"
		: s.maximizedId
			? "one pane"
			: s.layout === "grid" && s.panes.length > 2
				? `grid of ${s.panes.length}`
				: "row";

/** Holds the text of the editor `el` on the page that is open now. */
export function holdEdits(name: string, el: Element | null): () => void {
	const href = hrefFor(route.peek());
	const shows = (r: Route | undefined) => !!r && hrefFor(r) === href;
	const pane =
		el?.closest<HTMLElement>("[data-pane-id]")?.dataset.paneId ?? null;
	return holdText({
		name,
		staysIn(pages) {
			// The phone keeps the pages under the top one.
			if (isPhoneShell()) return pages.some(shows);
			const top = pages.at(-1);
			if (!top || isLayerRoute(top) || shows(top)) return true;
			return (
				pane !== null &&
				(pane !== activePaneId.peek() || top.view === "broadcast")
			);
		},
		staysInPanes: (now, next) =>
			drawnAs(now) === drawnAs(next) &&
			(pane === null || shows(next.panes.find((p) => p.id === pane)?.route)),
		ask: (lost) => confirmDiscard(lost.map((t) => t.name)),
	});
}
