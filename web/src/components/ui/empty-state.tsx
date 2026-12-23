import type { ReactNode } from "react";
import { cx } from "../../lib/cx.ts";

// In its own file: the sidebar shows it, so it is part of the first download,
// and the other states (states.tsx) are not.

type Action =
	| { label: string; onClick: () => void }
	| { label: string; href: string };

function ActionControl({
	action,
	primary,
}: {
	action: Action;
	primary?: boolean;
}) {
	const cls = cx("ds-btn", primary && "is-primary");
	return "href" in action ? (
		<a className={cls} href={action.href}>
			{action.label}
		</a>
	) : (
		<button type="button" className={cls} onClick={action.onClick}>
			{action.label}
		</button>
	);
}

/** Nothing here yet: an icon, one sentence, at most one action. */
export function EmptyState({
	icon,
	text,
	action,
	className,
}: {
	icon?: ReactNode;
	text: string;
	action?: Action;
	className?: string;
}) {
	return (
		<div className={cx("ds-state", className)} data-state="empty">
			{icon && (
				<span className="ds-state-icon" aria-hidden="true">
					{icon}
				</span>
			)}
			<p className="ds-state-text">{text}</p>
			{action && <ActionControl action={action} />}
		</div>
	);
}
