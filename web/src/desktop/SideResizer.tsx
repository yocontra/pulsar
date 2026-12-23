import { observer } from "../base/signals.ts";
import {
	clampSide,
	resetSideWidth,
	SIDE_MIN,
	SIDE_STEP,
	setSideWidth,
	sideMax,
	sideWidth,
} from "../lib/sidebar.ts";
import { usePointerResize } from "../lib/use-pointer-resize.ts";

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
			title="Drag to resize or double-click to reset."
			{...handlers}
		/>
	);
}

export const SideResizer = observer(SideResizerImpl);
