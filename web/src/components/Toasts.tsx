import { createPortal } from "react-dom";
import { lazy } from "../lib/lazy.tsx";
import { observer } from "../lib/signals.ts";
import { toasterWanted } from "../lib/toast.ts";

const ToasterHost = lazy<{ mobile: boolean }>(
	() => import("../lib/ToasterHost.tsx"),
	() => <></>,
	{ layer: true },
);

function ToastsImpl({ mobile }: { mobile: boolean }) {
	if (!toasterWanted.value) return null;
	return createPortal(
		<div className="p-toast-overlay">
			<ToasterHost mobile={mobile} />
		</div>,
		document.body,
	);
}

export const Toasts = observer(ToastsImpl);
