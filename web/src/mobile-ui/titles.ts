import { routeTitle } from "../lib/route-title.ts";
import { hrefFor, type Route, stack } from "../lib/router.ts";
import { pagesOf } from "./stack-pages.ts";

export const pageTitle = routeTitle;

export function backTitle(r: Route): string {
	const pages = pagesOf(stack.value);
	const i = pages.findIndex((p) => hrefFor(p) === hrefFor(r));
	const prev = i > 0 ? pages[i - 1] : pages[pages.length - 2];
	const t = prev ? pageTitle(prev) : "Back";
	return t.length > 12 ? "Back" : t;
}
