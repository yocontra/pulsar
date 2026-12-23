import type { KeyboardEvent } from "react";
import { cx } from "../../lib/cx.ts";

export interface SegmentOption<T extends string> {
	value: T;
	label: string;
	count?: number;
	disabled?: boolean;
}

/**
 * The one segmented control, for 2 to 4 choices. `kind="tabs"` when each
 * choice shows a different panel, else a radio group.
 */
export function SegmentedControl<T extends string>({
	label,
	value,
	options,
	onChange,
	kind = "radio",
	full = false,
	className,
}: {
	/** Accessible name; not shown. */
	label: string;
	value: T;
	options: readonly SegmentOption<T>[];
	onChange: (value: T) => void;
	kind?: "radio" | "tabs";
	/** Fill the width with equal segments. */
	full?: boolean;
	className?: string;
}) {
	const tabs = kind === "tabs";
	const onKey = (e: KeyboardEvent<HTMLButtonElement>) => {
		const step =
			e.key === "ArrowRight" || e.key === "ArrowDown"
				? 1
				: e.key === "ArrowLeft" || e.key === "ArrowUp"
					? -1
					: 0;
		if (!step) return;
		const live = options.filter((o) => !o.disabled);
		const i = live.findIndex((o) => o.value === value);
		const next = live[(i + step + live.length) % live.length];
		if (!next) return;
		e.preventDefault();
		onChange(next.value);
		const root = e.currentTarget.parentElement;
		requestAnimationFrame(() =>
			root
				?.querySelector<HTMLElement>(`[data-value="${CSS.escape(next.value)}"]`)
				?.focus(),
		);
	};
	// One object, so the roles stay a pair: tablist/tab or radiogroup/radio.
	const group = {
		role: tabs ? "tablist" : "radiogroup",
		"aria-label": label,
	};
	const known = options.some((o) => o.value === value);
	return (
		<div className={cx("ds-seg", full && "is-full", className)} {...group}>
			{options.map((o, i) => {
				const on = o.value === value;
				const item = tabs
					? { role: "tab", "aria-selected": on }
					: { role: "radio", "aria-checked": on };
				return (
					<button
						key={o.value}
						type="button"
						className="ds-seg-item"
						{...item}
						data-value={o.value}
						tabIndex={on || (!known && i === 0) ? 0 : -1}
						disabled={o.disabled}
						onClick={() => !on && onChange(o.value)}
						onKeyDown={onKey}
					>
						<span className="ds-seg-label">{o.label}</span>
						{o.count !== undefined && o.count > 0 && (
							<span className="ds-seg-count ds-num">{o.count}</span>
						)}
					</button>
				);
			})}
		</div>
	);
}
