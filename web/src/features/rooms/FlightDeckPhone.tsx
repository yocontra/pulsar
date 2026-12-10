import type { PageProps } from "../../lib/registry.tsx";
import { observer } from "../../lib/signals.ts";
import { PageShell } from "../../mobile/ui/PageShell.tsx";
import { FlightDeckBody, type Tab } from "./FlightDeckBody.tsx";

export const FlightDeckPhone = observer(function FlightDeckPhone({
	params,
}: PageProps) {
	const rawTab = params?.tab;
	const initialTab: Tab | undefined =
		rawTab === "schedules" || rawTab === "workflows" || rawTab === "lanes"
			? rawTab
			: undefined;
	return (
		<PageShell
			title="Flight Deck"
			route={{ view: "page", name: "flightdeck" }}
			testId="flightdeck-phone"
		>
			<FlightDeckBody initialTab={initialTab} mobile />
		</PageShell>
	);
});

export default FlightDeckPhone;
