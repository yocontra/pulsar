import { XIcon } from "lucide-react";
import type { ComponentProps } from "react";
import { inFlight } from "../lib/inflight.ts";
import { observer } from "../lib/signals.ts";

function CloseXImpl({
	tone,
	className = "",
	disabled,
	...rest
}: ComponentProps<"button"> & { tone?: "media" }) {
	return (
		<button
			type="button"
			aria-label="Close"
			title="Close"
			{...rest}
			disabled={disabled || inFlight.value > 0}
			className={`close-x${tone ? ` is-${tone}` : ""} ${className}`.trim()}
		>
			<XIcon aria-hidden="true" strokeWidth={2.4} />
		</button>
	);
}

export const CloseX = observer(CloseXImpl);
