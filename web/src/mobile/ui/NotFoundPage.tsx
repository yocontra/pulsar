import { lazy } from "../../lib/lazy.tsx";
import type { Route } from "../../lib/router.ts";
import { PageShell } from "./PageShell.tsx";

// Rare: the text and button are not part of the first download.
const NotFound = lazy<{ heading?: boolean }>(() =>
	import("../../components/ui/states.tsx").then((m) => ({
		default: m.NotFound,
	})),
);

/** A link that opens no page on the phone: unknown, retired or desktop only. */
export function NotFoundPage({ route }: { route: Route }) {
	return (
		<PageShell
			title="Page not found"
			route={route}
			large={false}
			testId="page-not-found"
		>
			<NotFound heading={false} />
		</PageShell>
	);
}
