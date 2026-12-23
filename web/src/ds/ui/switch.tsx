import type { InputHTMLAttributes } from "react";
import { cx } from "../../lib/cx.ts";

/**
 * The one on/off switch of the desktop shell and of every shared page. A
 * phone list row uses `ToggleRow` (src/mobile/ui/rows.tsx). Give `label`
 * when the switch is not inside a `<label>` with visible text.
 */
export function Switch({
	checked,
	onChange,
	label,
	className,
	...rest
}: Omit<
	InputHTMLAttributes<HTMLInputElement>,
	"type" | "role" | "checked" | "onChange"
> & {
	checked: boolean;
	onChange: (on: boolean) => void;
	/** Accessible name. */
	label?: string;
}) {
	return (
		<input
			{...rest}
			type="checkbox"
			role="switch"
			className={cx("ds-switch", className)}
			aria-label={label}
			aria-checked={checked}
			checked={checked}
			onChange={(e) => onChange(e.currentTarget.checked)}
		/>
	);
}
