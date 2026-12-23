import { post } from "../../api/client.ts";
import type { CatchUpItem } from "../../api/types.ts";
import { queryClient } from "../../data/runtime.ts";
import { back, navigate, type Route, route, stack } from "../../lib/router.ts";
import type { ReadUndo } from "./bulk.ts";

export const catchUpRoute = { view: "page", name: "catch-up" } as const;
export function reviewRoute(id: string, at: string): Route {
	return { ...catchUpRoute, arg: id, params: { at } };
}

export function returnToQueue() {
	const previous = stack.peek().at(-2);
	if (
		history.state?.fromCatchUp ||
		(previous?.view === "page" &&
			previous.name === catchUpRoute.name &&
			!previous.arg)
	)
		back();
	else navigate(catchUpRoute, { replace: true });
}

export function openReview(item: CatchUpItem) {
	navigate(reviewRoute(item.id, String(item.at)));
	history.replaceState({ ...history.state, fromCatchUp: true }, "");
}

export function openResult(item: CatchUpItem, replace = false) {
	selected = item;
	navigate({ view: "agent", id: item.id, event: item.event }, { replace });
}

let selected: CatchUpItem | undefined;
export async function saveRead(item: CatchUpItem): Promise<ReadUndo> {
	const r = await post<{ prev?: number | null }>("/catch-up/read", {
		id: item.id,
		at: item.at,
	});
	return { id: item.id, at: item.at, prev: r.prev ?? null };
}
export function saveUnread(items: readonly ReadUndo[]) {
	return post("/catch-up/unread", { items });
}
if (typeof window !== "undefined")
	window.addEventListener("pulsar:event-visible", (event) => {
		const current = route.peek();
		const detail = (event as CustomEvent<{ agentId: string; eventId: string }>)
			.detail;
		if (
			(current.view === "agent" || current.view === "subagent") &&
			current.id === selected?.id &&
			selected?.event &&
			selected.id === detail?.agentId &&
			selected.event === detail.eventId
		) {
			const item = selected;
			selected = undefined;
			void saveRead(item)
				.then(() => queryClient.invalidateQueries({ queryKey: ["catch-up"] }))
				.catch(() => {});
		}
	});
