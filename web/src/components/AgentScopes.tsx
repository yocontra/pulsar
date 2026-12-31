import {
	CloudIcon,
	ListChecksIcon,
	MegaphoneIcon,
	MessagesSquareIcon,
} from "lucide-react";
import { observer } from "../base/signals.ts";
import { navigate } from "../lib/router.ts";
import { can } from "../lib/store.ts";

const PAGES = [
	["rooms", "rooms", MessagesSquareIcon, "Groups"],
	["lanes", "flightdeck", ListChecksIcon, "Tasks"],
	["hosted", "hosted", CloudIcon, "Hosted"],
] as const;

export const AgentScopes = observer(function AgentScopes() {
	return (
		<nav
			aria-label="Agent actions"
			className="flex flex-wrap items-center gap-2 mb-4 min-h-10 min-w-0"
		>
			{PAGES.map(
				([feature, name, Icon, label]) =>
					can(feature) && (
						<button
							key={name}
							type="button"
							className="ds-btn"
							onClick={() => navigate({ view: "page", name })}
						>
							<Icon aria-hidden="true" />
							{label}
						</button>
					),
			)}
			<button
				type="button"
				className="ds-btn"
				title="Send separate messages"
				onClick={() => navigate({ view: "broadcast", selector: "*" })}
			>
				<MegaphoneIcon aria-hidden="true" />
				Broadcast
			</button>
		</nav>
	);
});
