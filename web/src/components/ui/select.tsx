import { ChevronDownIcon } from "lucide-react";
import type { ComponentProps, ReactNode } from "react";
import { cx } from "../../lib/cx.ts";

/**
 * The one wrapper for the native select. No other file may render the
 * element (see web/test/design-rules.test.ts). Give it a visible label or
 * `aria-label`. Pass `options`, or `<option>` children.
 */
export function Select({
	options,
	children,
	className,
	wrapClassName,
	...props
}: Omit<ComponentProps<"select">, "children"> & {
	options?: readonly { value: string; label: string; disabled?: boolean }[];
	children?: ReactNode;
	/** Class for the wrapper (width, margin). `className` goes to the control. */
	wrapClassName?: string;
}) {
	return (
		<span className={cx("ds-select", wrapClassName)}>
			<select className={cx("ds-select-control", className)} {...props}>
				{options
					? options.map((o) => (
							<option key={o.value} value={o.value} disabled={o.disabled}>
								{o.label}
							</option>
						))
					: children}
			</select>
			<ChevronDownIcon className="ds-select-arrow" aria-hidden="true" />
		</span>
	);
}
