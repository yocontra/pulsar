import {
	CopyIcon,
	KeyboardIcon,
	LayoutGridIcon,
	SparklesIcon,
	SquarePenIcon,
	XIcon,
} from "lucide-react";
import { openDraft } from "../features/launch/open.ts";
import { copyText } from "../lib/clipboard.ts";
import { navigate } from "../lib/router.ts";
import { observer, signal } from "../lib/signals.ts";
import { readStorage, removeStorage, writeStorage } from "../lib/storage.ts";
import { can } from "../lib/store.ts";
import { showHelp } from "./chrome.tsx";

const WELCOME_DISMISSED_KEY = "pulsar.welcome.dismissed.v1";

const welcomeDismissed = signal<boolean>(
	readStorage(WELCOME_DISMISSED_KEY) === "1",
);

function dismissWelcome(): void {
	welcomeDismissed.value = true;
	writeStorage(WELCOME_DISMISSED_KEY, "1");
}

export function restoreWelcome(): void {
	welcomeDismissed.value = false;
	removeStorage(WELCOME_DISMISSED_KEY);
	if (typeof window !== "undefined") {
		window.dispatchEvent(new Event("pulsar:welcome-restore"));
	}
}

function WelcomeCardImpl() {
	if (welcomeDismissed.value) return null;
	return (
		<section
			className="d-card ds-stack gap-3 px-[18px] py-4 mt-4"
			aria-label="Welcome to Pulsar"
			data-welcome-card
		>
			<div className="flex items-start justify-between gap-3">
				<div className="flex items-start gap-3">
					<span
						className="inline-flex items-center justify-center size-[34px] rounded-[10px] bg-[color-mix(in_srgb,var(--d-accent)_14%,transparent)] text-[var(--d-accent)] shrink-0 [&>svg]:size-[18px]"
						aria-hidden="true"
					>
						<SparklesIcon />
					</span>
					<div>
						<h2 className="m-0 text-[15px] font-semibold text-[var(--d-fg)]">
							Welcome to Pulsar
						</h2>
						<p className="mt-[3px] mb-0 text-[13px] text-[var(--d-fg-2)]">
							Coordinate agents across machines, rooms, lanes, and live
							approvals from one deck.
						</p>
					</div>
				</div>
				<button
					type="button"
					className="d-btn ghost sm icon"
					aria-label="Dismiss welcome card"
					title="Dismiss welcome card"
					onClick={() => dismissWelcome()}
				>
					<XIcon aria-hidden="true" />
				</button>
			</div>

			<div className="d-welcome-cli flex items-center flex-wrap gap-2 px-2.5 py-2 rounded-[10px] bg-[var(--d-surface-2,rgba(128,128,128,0.08))]">
				<span className="text-[12px] text-[var(--d-fg-2)]">
					Connect another machine
				</span>
				<code className="d-code">npx pulsar setup</code>
				<button
					type="button"
					className="d-btn ghost sm"
					aria-label="Copy setup command"
					onClick={() =>
						void copyText("npx pulsar setup", "Copied setup command")
					}
				>
					<CopyIcon aria-hidden="true" />
					Copy
				</button>
			</div>

			<div className="d-welcome-actions flex items-center flex-wrap gap-2">
				{can("launch") && (
					<button
						type="button"
						className="d-btn sm primary"
						onClick={() => openDraft()}
					>
						<SquarePenIcon aria-hidden="true" />
						Start a session
					</button>
				)}
				<button
					type="button"
					className="d-btn sm"
					onClick={() => navigate({ view: "page", name: "flight-deck" })}
				>
					<LayoutGridIcon aria-hidden="true" />
					Flight Deck
				</button>
				<button
					type="button"
					className="d-btn sm"
					onClick={() => (showHelp.value = true)}
				>
					<KeyboardIcon aria-hidden="true" />
					Keyboard shortcuts
				</button>
			</div>
		</section>
	);
}

export default observer(WelcomeCardImpl);
