import {
	CloudIcon,
	ListChecksIcon,
	MegaphoneIcon,
	MessagesSquareIcon,
} from "lucide-react";
import { observer } from "../base/signals.ts";
import { navigate } from "../lib/router.ts";
import { can } from "../lib/store.ts";

export const AgentScopes = observer(function AgentScopes() {
	return (
		<nav
			aria-label="Agent actions"
			className="flex flex-wrap items-center gap-2 mb-4 min-h-10 min-w-0"
		>
			{can("rooms") && (
				<button
					type="button"
					className="ds-btn"
					onClick={() => navigate({ view: "page", name: "rooms" })}
				>
					<MessagesSquareIcon aria-hidden="true" />
					Groups
				</button>
			)}
			{can("lanes") && (
				<button
					type="button"
					className="ds-btn"
					onClick={() => navigate({ view: "page", name: "flightdeck" })}
				>
					<ListChecksIcon aria-hidden="true" />
					Tasks
				</button>
			)}
			{can("hosted") && (
				<button
					type="button"
					className="ds-btn"
					onClick={() => navigate({ view: "page", name: "hosted" })}
				>
					<CloudIcon aria-hidden="true" />
					Hosted
				</button>
			)}
			<button
				type="button"
				className="ds-btn"
				title="Send separate messages"
				onClick={() => navigate({ view: "broadcast", selector: "*" })}
			>
				<MegaphoneIcon aria-hidden="true" />
				Message agents
			</button>
		</nav>
	);
});
