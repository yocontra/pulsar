import { useState } from "react";
import { cx } from "../../lib/cx.ts";
import { timeText } from "../../lib/format.ts";

// In its own file: the app shell shows it offline, so it is part of the first
// download, and the other states (states.tsx) are not.
const CONNECTION_TEXT = {
	offline: "Offline",
	connecting: "Connecting…",
	reconnecting: "Reconnecting…",
} as const;

/** The one connection strip: state, age of the data on screen, retry. */
export function ConnectionNotice({
	state,
	updatedAt,
	onRetry,
	now,
	className,
}: {
	state: keyof typeof CONNECTION_TEXT;
	/** When the data on screen was last current. */
	updatedAt?: number | null;
	onRetry?: () => unknown;
	now?: number;
	className?: string;
}) {
	const [busy, setBusy] = useState(false);
	const at = updatedAt ? timeText(updatedAt, "relative", now) : "";
	const retry = async () => {
		setBusy(true);
		try {
			await onRetry?.();
		} catch {
			// Still offline: the strip stays.
		} finally {
			setBusy(false);
		}
	};
	return (
		<div
			className={cx("ds-conn-notice", className)}
			data-state={state}
			role="status"
		>
			<span className="ds-conn-notice-text">
				{CONNECTION_TEXT[state]}
				{at
					? ` · Saved data from ${at === "now" ? "a moment ago" : at}`
					: state === "offline"
						? " · Showing saved data"
						: ""}
			</span>
			{onRetry && (
				<button
					type="button"
					className="ds-conn-notice-retry"
					disabled={busy}
					onClick={() => void retry()}
				>
					{busy ? "Trying…" : "Try again"}
				</button>
			)}
		</div>
	);
}
