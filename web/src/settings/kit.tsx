import { ArrowUpRightIcon } from "lucide-react";
import type { ReactNode } from "react";
import { ErrorState, SkeletonGroup, SkeletonText } from "../ds/index.ts";

// The one set of parts for a Settings section on the desktop. Phone sections
// use the grouped-list rows in src/mobile/ui/rows.tsx.

/** A card of rows. */
export function SetCard({
	children,
	section,
	busy,
}: {
	children: ReactNode;
	section?: string;
	busy?: boolean;
}) {
	return (
		<ul
			className="d-card d-set-card min-w-0"
			data-section={section}
			aria-busy={busy || undefined}
		>
			{children}
		</ul>
	);
}

/** Label, optional help line, and the control or value at the end. */
export function SetRow({
	label,
	help,
	helpId,
	alert,
	children,
}: {
	label: ReactNode;
	help?: ReactNode;
	/** For `aria-describedby` on the control. */
	helpId?: string;
	/** The help line is an error. */
	alert?: boolean;
	children?: ReactNode;
}) {
	return (
		<li className="d-set-row min-w-0">
			{help ? (
				<span className="d-set-text [overflow-wrap:anywhere]">
					<span className="d-set-label flex-wrap">{label}</span>
					<span
						className={
							alert ? "d-set-help text-[var(--ds-danger-text)]" : "d-set-help"
						}
						id={helpId}
						role={alert ? "alert" : undefined}
					>
						{help}
					</span>
				</span>
			) : (
				<span className="d-set-label min-w-0 flex-wrap [overflow-wrap:anywhere]">
					{label}
				</span>
			)}
			{children}
		</li>
	);
}

/** A read-only value at the end of a row. Long values wrap. */
export function SetValue({ children }: { children: ReactNode }) {
	return (
		<span className="min-w-0 max-w-[60%] text-right text-[var(--d-fg-2)] [overflow-wrap:anywhere]">
			{children}
		</span>
	);
}

export function SetSwitch({
	label,
	checked,
	disabled,
	onChange,
	setting,
	describedBy,
}: {
	/** Accessible name; the row shows the visible label. */
	label: string;
	checked: boolean;
	disabled?: boolean;
	onChange: (on: boolean) => void;
	setting?: string;
	describedBy?: string;
}) {
	return (
		<input
			type="checkbox"
			role="switch"
			className="d-switch"
			aria-label={label}
			aria-checked={checked}
			aria-describedby={describedBy}
			checked={checked}
			disabled={disabled}
			data-setting={setting}
			onChange={(e) => onChange(e.currentTarget.checked)}
		/>
	);
}

/** A heading inside a card, above a set of rows. */
export function SetSubhead({ children }: { children: ReactNode }) {
	return (
		<h4 className="m-0 mt-4 mb-1 text-[length:var(--ds-text-secondary)] font-[var(--ds-weight-semibold)] text-[var(--ds-text-2)]">
			{children}
		</h4>
	);
}

/** A button that closes Settings and opens another page. */
export function LeaveButton({
	children,
	onClick,
}: {
	children: ReactNode;
	onClick: () => void;
}) {
	return (
		<button type="button" className="ds-btn is-sm flex-none" onClick={onClick}>
			{children}
			<ArrowUpRightIcon aria-hidden="true" />
		</button>
	);
}

/** A list card with its three load states kept apart: loading, failed, empty. */
export function SetList<T>({
	items,
	failed,
	what,
	onRetry,
	empty,
	render,
}: {
	items: T[] | null;
	failed?: boolean;
	/** Completes "Couldn't …" for the error row. */
	what: string;
	onRetry?: () => unknown;
	empty: ReactNode;
	render: (items: T[]) => ReactNode;
}) {
	if (failed) return <ErrorState inline what={what} onRetry={onRetry} />;
	if (items === null)
		return (
			<SkeletonGroup label="Loading">
				<ul className="d-card d-set-card">
					{[5, 7].map((w) => (
						<li className="d-set-row" key={w}>
							<span className="d-set-text">
								<SkeletonText w={w as 5 | 7} />
								<SkeletonText w={8} />
							</span>
						</li>
					))}
				</ul>
			</SkeletonGroup>
		);
	if (items.length === 0)
		return (
			<p className="m-0 rounded-xl border border-dashed border-[var(--d-line-strong)] px-4 py-3.5 text-[13px] text-[var(--d-fg-2)]">
				{empty}
			</p>
		);
	return <SetCard>{render(items)}</SetCard>;
}
