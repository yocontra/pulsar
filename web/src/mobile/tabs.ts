import { backBy, hrefFor, navigate, type Route, stack } from "../lib/router.ts";
import { computed } from "../lib/signals.ts";

export type TabId = "agents" | "needs" | "usage" | "settings";

export const TABS: { id: TabId; route: Route; label: string }[] = [
	{ id: "agents", route: { view: "home" }, label: "Agents" },
	{ id: "needs", route: { view: "needs" }, label: "Needs You" },
	{ id: "usage", route: { view: "page", name: "usage" }, label: "Usage" },
	{ id: "settings", route: { view: "settings" }, label: "Settings" },
];

export function tabOf(r: Route | undefined): TabId | null {
	if (!r) return null;
	const href = hrefFor(r);
	return TABS.find((t) => hrefFor(t.route) === href)?.id ?? null;
}

export function tabStart(s: Route[]): number {
	const t = tabOf(s[1]);
	return s[0]?.view === "home" && t && t !== "agents" ? 1 : 0;
}

export const activeTab = computed<TabId>(() => {
	const s = stack.value;
	const top = tabOf(s[s.length - 1]);
	if (top) return top;
	return tabStart(s) === 1 ? (tabOf(s[1]) ?? "agents") : "agents";
});

export const atTabRoot = computed(() => {
	const s = stack.value;
	return tabOf(s[s.length - 1]) !== null;
});

const scrollTops = new Map<TabId, number>();

async function topScroller(): Promise<HTMLElement | null> {
	const content = document.querySelector<HTMLIonContentElement>(
		"ion-nav > .ion-page:last-child ion-content",
	);
	return content ? content.getScrollElement() : null;
}

function rememberScroll(tab: TabId) {
	void topScroller().then((el) => {
		if (el) scrollTops.set(tab, el.scrollTop);
	});
}

function restoreScroll(tab: TabId) {
	const top = scrollTops.get(tab) ?? 0;
	if (top <= 0) return;
	const end = performance.now() + 1500;
	const tick = async () => {
		const el = await topScroller();
		if (el && activeTab.peek() === tab && el.scrollHeight > el.clientHeight) {
			el.scrollTop = top;
			return;
		}
		if (performance.now() < end) requestAnimationFrame(() => void tick());
	};
	requestAnimationFrame(() => void tick());
}

export function selectTab(id: TabId) {
	const s = stack.peek();
	const cur = activeTab.peek();
	const start = tabStart(s);
	if (id === cur) {
		const above = s.length - 1 - start;
		if (above > 0 && !tabOf(s[s.length - 1])) backBy(above);
		else
			void document
				.querySelector<HTMLIonContentElement>(
					"ion-nav > .ion-page:last-child ion-content",
				)
				?.scrollToTop(300);
		return;
	}
	rememberScroll(cur);
	const tab = TABS.find((t) => t.id === id);
	if (!tab) return;
	if (id === "agents") {
		if (s.length > 1) backBy(s.length - 1);
	} else if (cur === "agents" && s.length === 1)
		navigate(tab.route, { animated: false });
	else navigate(tab.route, { replace: true });
	restoreScroll(id);
}
