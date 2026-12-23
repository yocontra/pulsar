import { type ReactNode, useId } from "react";
import { cx } from "../../lib/cx.ts";

/**
 * Shows why a control is disabled as visible text, not only in a tooltip.
 * `children` gets the id of the reason text to set as `aria-describedby`.
 * With no `reason` it renders the control alone.
 */
export function DisabledReason({
	reason,
	children,
	className,
}: {
	reason?: string | false | null;
	children: ReactNode | ((describedBy: string | undefined) => ReactNode);
	className?: string;
}) {
	const id = useId();
	const control =
		typeof children === "function"
			? children(reason ? id : undefined)
			: children;
	if (!reason) return <>{control}</>;
	return (
		<span className={cx("ds-disabled", className)}>
			{control}
			<span className="ds-disabled-reason" id={id}>
				{reason}
			</span>
		</span>
	);
}
