import type { PageProps } from "../../lib/registry.tsx";
import { observer } from "../../lib/signals.ts";
import { FlightDeckBody, type Tab } from "./FlightDeckBody.tsx";

export const FlightDeckDesktop = observer(function FlightDeckDesktop({
	params,
}: PageProps) {
	const rawTab = params?.tab;
	const initialTab: Tab | undefined =
		rawTab === "schedules" || rawTab === "workflows" || rawTab === "lanes"
			? rawTab
			: undefined;
	return (
		<main className="fd-page" aria-label="Flight Deck">
			<header className="fd-head">
				<div className="fd-head-top">
					<h1>Flight Deck</h1>
					<span className="fd-muted">
						Task lanes, durable workflows &amp; scheduled heartbeats
					</span>
				</div>
			</header>
			<FlightDeckBody initialTab={initialTab} />
		</main>
	);
});

export default FlightDeckDesktop;
