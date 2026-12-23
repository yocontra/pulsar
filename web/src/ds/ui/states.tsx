import { type ReactNode, useState } from "react";
import { apiErrorText } from "../../lib/api-error.ts";
import { cx } from "../../lib/cx.ts";
import { Skeleton, SkeletonGroup, SkeletonText } from "./skeleton.tsx";

export { ConnectionNotice } from "./connection-notice.tsx";
export { EmptyState } from "./empty-state.tsx";

/**
 * Loading placeholder for a list. Pass `row` (the real row's markup with
 * `SkeletonText`/`SkeletonAvatar` in place of content) to keep heights exact.
 */
export function LoadingRows({
	rows = 3,
	row,
	avatar = false,
	label = "Loading",
	className,
}: {
	rows?: number;
	row?: ReactNode;
	avatar?: boolean;
	label?: string;
	className?: string;
}) {
	return (
		<SkeletonGroup label={label} className={cx("ds-loading-rows", className)}>
			{Array.from({ length: rows }, (_, i) => (
				<div key={i} className={row ? undefined : "ds-loading-row"}>
					{row ?? (
						<>
							{avatar && <Skeleton className="ds-loading-avatar" />}
							<span className="ds-loading-text">
								<SkeletonText w={i % 2 ? 4 : 6} />
								<SkeletonText w={i % 2 ? 8 : 7} />
							</span>
						</>
					)}
				</div>
			))}
		</SkeletonGroup>
	);
}

/**
 * A load or an action failed. Says what failed in plain words and offers
 * "Try again". Never render the empty state for a failed load.
 * `what` completes "Couldn't …" ("load schedules"); `error` picks the reason.
 */
export function ErrorState({
	what,
	error,
	onRetry,
	retryLabel = "Try again",
	inline = false,
	className,
}: {
	what: string;
	error?: unknown;
	onRetry?: () => unknown;
	retryLabel?: string;
	/** One row, for use inside a card or a form. */
	inline?: boolean;
	className?: string;
}) {
	const [busy, setBusy] = useState(false);
	const retry = async () => {
		setBusy(true);
		try {
			await onRetry?.();
		} catch {
			// The caller's state shows the new failure.
		} finally {
			setBusy(false);
		}
	};
	return (
		<div
			className={cx("ds-state", inline && "is-inline", className)}
			data-state="error"
			role="alert"
		>
			<p className="ds-state-text">{apiErrorText(error, what)}</p>
			{onRetry && (
				<button
					type="button"
					className="ds-btn"
					disabled={busy}
					onClick={() => void retry()}
				>
					{busy ? "Trying…" : retryLabel}
				</button>
			)}
		</div>
	);
}

/** The view for a link that leads nowhere in this shell. */
export function NotFound({
	heading = true,
	className,
}: {
	/** False when the shell's own header already says "Page not found". */
	heading?: boolean;
	className?: string;
}) {
	return (
		<div
			className={cx("ds-state ds-not-found", className)}
			data-state="not-found"
		>
			{heading && <h1 className="ds-state-title">Page not found</h1>}
			<p className="ds-state-text">
				This link does not open a page here. It can be old or mistyped.
			</p>
			<a className="ds-btn is-primary" href="#/">
				Go to Agents
			</a>
		</div>
	);
}
