import { CheckIcon } from "lucide-react";
import type { ReactNode } from "react";
import { ErrorState } from "../ds/index.ts";
import { back } from "../lib/router.ts";
import { Bar } from "../mobile-ui/agent-rows.tsx";
import { ListItem } from "../mobile-ui/GroupedList.tsx";
import { LinkRow } from "../mobile-ui/rows.tsx";

// Rows that a phone Settings section needs on top of src/mobile-ui/rows.tsx.
// They go inside a `GroupedList`, so every section has the same card, inset
// and row height.

/** Call before a slow save: the result goes back only from this same page. */
export function leaveLater() {
	const page = location.hash;
	return () => {
		if (location.hash === page) back();
	};
}

/** A text field in a list: the label above its control. */
export function FieldRow({
	label,
	children,
}: {
	label: string;
	children: ReactNode;
}) {
	return (
		<ListItem
			titleWrapClassName="p-set-field-wrap"
			title={
				// biome-ignore lint/a11y/noLabelWithoutControl: the control is `children`
				<label className="p-set-field">
					<span>{label}</span>
					{children}
				</label>
			}
		/>
	);
}

/** One choice of a radio group list. The check marks the current one. */
export function RadioRow({
	title,
	checked,
	disabled,
	onClick,
}: {
	title: string;
	checked: boolean;
	disabled?: boolean;
	onClick: () => void;
}) {
	return (
		<LinkRow
			title={title}
			role="radio"
			checked={checked}
			chevron={false}
			disabled={disabled}
			onClick={onClick}
			after={
				checked ? (
					<CheckIcon aria-hidden="true" className="p-set-check" />
				) : undefined
			}
		/>
	);
}

/** A row that does something (Save, Add, Delete), not one that opens a page. */
export function ActionRow({
	title,
	onClick,
	disabled,
	why,
	danger,
	label,
}: {
	title: string;
	onClick: () => void;
	disabled?: boolean;
	/** Why the row is disabled, shown under its title. */
	why?: string;
	danger?: boolean;
	label?: string;
}) {
	return (
		<LinkRow
			title={
				<span className={danger ? "p-li-action is-danger" : "p-li-action"}>
					{title}
				</span>
			}
			chevron={false}
			disabled={disabled}
			why={why}
			label={label}
			onClick={onClick}
		/>
	);
}

/** The value at the end of a row. A long one is cut, the title is not. */
export function RowValue({ children }: { children: ReactNode }) {
	return <span className="p-setting-summary">{children}</span>;
}

/** Rows that stand in for a list that is loading. */
export function SkeletonRows({ rows = 2 }: { rows?: number }) {
	return (
		<>
			{[46, 62, 38].slice(0, rows).map((w) => (
				<ListItem key={w} className="p-sk-item" title={<Bar w={w} />} />
			))}
		</>
	);
}

/** A failed load inside a group, with its retry. */
export function ErrorRow({
	what,
	onRetry,
}: {
	what: string;
	onRetry: () => unknown;
}) {
	return (
		<ListItem title={<ErrorState inline what={what} onRetry={onRetry} />} />
	);
}
