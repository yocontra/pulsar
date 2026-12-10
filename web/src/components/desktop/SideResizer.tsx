import {
	clampSide,
	resetSideWidth,
	SIDE_MIN,
	SIDE_STEP,
	setSideWidth,
	sideMax,
	sideWidth,
} from "../../lib/sidebar.ts";
import { observer } from "../../lib/signals.ts";
import { usePointerResize } from "../../lib/use-pointer-resize.ts";

/**
 * The sidebar's resize handle on its right edge: drag it, use the arrow keys
 * (±16 px) or Home / End (narrowest / widest), double-click to reset. The
 * width persists per device (lib/sidebar.ts).
 */
function SideResizerImpl() {
	const w = sideWidth.value;
	const handlers = usePointerResize({
		orientation: "vertical",
		value: w,
		min: SIDE_MIN,
		max: sideMax(),
		step: SIDE_STEP,
		clamp: clampSide,
		onChange: (next, commit) => setSideWidth(next, commit),
		onReset: resetSideWidth,
	});
	return (
		<div
			role="separator"
			className="d-side-resizer"
			aria-label="Resize sidebar"
			title="Drag to resize. Double-click to reset."
			{...handlers}
		/>
	);
}

export const SideResizer = observer(SideResizerImpl);
