import type { PageProps } from "../../lib/registry.tsx";
import { PageShell } from "../../mobile/ui/PageShell.tsx";
import { Feed } from "./CatchUp.tsx";
import { catchUpRoute, reviewRoute } from "./navigation.ts";
import { TurnReview } from "./TurnReview.tsx";

export default function CatchUpPhone({ arg, params }: PageProps) {
	if (arg && params.at)
		return (
			<PageShell
				title="Review update"
				large={false}
				route={reviewRoute(arg, params.at)}
			>
				<TurnReview id={arg} at={params.at} />
			</PageShell>
		);
	return (
		<PageShell title="Updates" route={catchUpRoute}>
			<Feed agent={arg} />
		</PageShell>
	);
}
