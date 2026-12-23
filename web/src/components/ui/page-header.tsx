import { ChevronLeftIcon, XIcon } from "lucide-react";
import type { ReactNode } from "react";
import { cx } from "../../lib/cx.ts";

/**
 * The header of a page or a panel: optional back, title, optional subtitle,
 * actions, optional close. Phone routes get the same parts from `PageShell`.
 */
export function PageHeader({
	title,
	subtitle,
	onBack,
	backLabel = "Back",
	onClose,
	closeLabel = "Close",
	actions,
	className,
}: {
	title: string;
	subtitle?: ReactNode;
	onBack?: () => void;
	backLabel?: string;
	onClose?: () => void;
	closeLabel?: string;
	actions?: ReactNode;
	className?: string;
}) {
	return (
		<header className={cx("ds-head", className)}>
			{onBack && (
				<button
					type="button"
					className="ds-head-btn"
					aria-label={backLabel}
					title={backLabel}
					onClick={onBack}
				>
					<ChevronLeftIcon aria-hidden="true" />
				</button>
			)}
			<div className="ds-head-titles">
				<h1 className="ds-head-title">{title}</h1>
				{subtitle && <p className="ds-head-sub">{subtitle}</p>}
			</div>
			{actions && <div className="ds-head-actions">{actions}</div>}
			{onClose && (
				<button
					type="button"
					className="ds-head-btn"
					aria-label={closeLabel}
					title={closeLabel}
					onClick={onClose}
				>
					<XIcon aria-hidden="true" />
				</button>
			)}
		</header>
	);
}

/** The one section header: sentence-case title, optional count and actions. */
export function SectionHeader({
	title,
	count,
	actions,
	as: Tag = "h2",
	id,
	className,
}: {
	title: string;
	count?: number | string;
	actions?: ReactNode;
	as?: "h2" | "h3" | "h4";
	id?: string;
	className?: string;
}) {
	return (
		<div className={cx("ds-section-head", className)}>
			<Tag className="ds-section-title" id={id}>
				{title}
			</Tag>
			{count !== undefined && count !== "" && (
				<span className="ds-section-count ds-num">{count}</span>
			)}
			{actions && <div className="ds-section-actions">{actions}</div>}
		</div>
	);
}
