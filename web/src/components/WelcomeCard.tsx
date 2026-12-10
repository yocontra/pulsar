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
import { can } from "../lib/store.ts";
import { showHelp } from "./chrome.tsx";

export const WELCOME_DISMISSED_KEY = "pulsar.welcome.dismissed.v1";

function readDismissed(): boolean {
	try {
		return globalThis.localStorage?.getItem(WELCOME_DISMISSED_KEY) === "1";
	} catch {
		return false;
	}
}

export const welcomeDismissed = signal<boolean>(readDismissed());

export function dismissWelcome(): void {
	welcomeDismissed.value = true;
	try {
		globalThis.localStorage?.setItem(WELCOME_DISMISSED_KEY, "1");
	} catch {}
}

export function restoreWelcome(): void {
	welcomeDismissed.value = false;
	try {
		globalThis.localStorage?.removeItem(WELCOME_DISMISSED_KEY);
	} catch {}
	if (typeof window !== "undefined") {
		window.dispatchEvent(new Event("pulsar:welcome-restore"));
	}
}

function WelcomeCardImpl() {
	if (welcomeDismissed.value) return null;
	return (
		<section
			className="d-card d-welcome"
			aria-label="Welcome to Pulsar"
			data-welcome-card
		>
			<div className="d-welcome-head">
				<div className="d-welcome-id">
					<span className="d-welcome-badge" aria-hidden="true">
						<SparklesIcon />
					</span>
					<div>
						<h2 className="d-welcome-title">Welcome to Pulsar</h2>
						<p className="d-welcome-sub">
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

			<div className="d-welcome-cli">
				<span className="d-welcome-cli-label">Connect another machine</span>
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

			<div className="d-welcome-actions">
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
