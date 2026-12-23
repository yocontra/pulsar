import { SearchIcon } from "lucide-react";
import { createElement, lazy, Suspense } from "react";
import { lazy as lazyPage, PageWait } from "../../lib/lazy.tsx";
import {
	registerPage,
	registerPaletteProvider,
	registerSlot,
	type SlotProps,
} from "../../lib/registry.tsx";

import { savedScopes } from "./scopes.ts";

for (const scope of ["local", "peers"] as const)
	registerPaletteProvider({
		id: `search.sessions.${scope}`,
		group: savedScopes[scope],
		order: scope === "local" ? 90 : 91,
		search: async (q, signal) =>
			(await import("./palette.tsx")).savedResults(q, scope, signal),
	});

registerPaletteProvider({
	id: "search.messages",
	group: "In messages",
	order: 100,
	search: async (q, signal) =>
		(await import("./palette.tsx")).messageResults(q, signal),
});

const LazyFindDesktop = lazy(() => import("./FindBar.tsx"));
const LazyFindPhone = lazy(() => import("./FindBarPhone.tsx"));

function FindPlaceholder({ mobile }: { mobile: boolean }) {
	if (mobile)
		return (
			<span className="p-find-btn">
				{createElement(
					"ion-button",
					{ "aria-label": "Find in messages", disabled: true },
					<SearchIcon />,
				)}
			</span>
		);
	return (
		<span title="Find in messages">
			<button
				type="button"
				className="ds-btn is-sm msr-toggle"
				aria-label="Find in messages"
				title="Find in messages"
				disabled
			>
				<SearchIcon aria-hidden="true" />
				<span className="d-btn-label">Find</span>
			</button>
		</span>
	);
}

const Find = (
	props: SlotProps["session.header"] | SlotProps["subagent.header"],
) => (
	<Suspense fallback={<FindPlaceholder mobile={props.mobile} />}>
		{props.mobile ? (
			<LazyFindPhone {...props} />
		) : (
			<LazyFindDesktop {...props} />
		)}
	</Suspense>
);
registerSlot("session.header", { id: "search.find", component: Find });
registerSlot("archive.header", { id: "search.find", component: Find });
registerSlot("subagent.header", { id: "search.find", component: Find });

const LazyHome = lazy(() => import("./HomeResults.tsx"));
registerSlot("home.search", {
	id: "search.messages",
	component: (props) => (
		<Suspense fallback={null}>
			<LazyHome {...props} />
		</Suspense>
	),
});

const loadPage = () => import("./SearchPage.tsx");
const Page = lazyPage(loadPage, PageWait);
registerPage({ name: "search", phone: Page });
