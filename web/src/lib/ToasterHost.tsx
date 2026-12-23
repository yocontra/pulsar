import "sonner/dist/styles.css";
import "../styles/toasts.css";
import { useEffect } from "react";
import { Toaster, toast } from "sonner";

import { observer } from "../base/signals.ts";
import { toasterReady } from "./toast.ts";

function ToasterHost({ mobile }: { mobile: boolean }) {
	useEffect(() => toasterReady(toast), []);
	return (
		<Toaster
			className="p-toaster"
			position={mobile ? "top-center" : "bottom-right"}
			visibleToasts={mobile ? 1 : 3}
			swipeDirections={mobile ? ["top", "left", "right"] : undefined}
			theme="light"
			mobileOffset={{
				top: "max(12px, calc(var(--sat, 0px) + 6px))",
				left: 16,
				right: 16,
			}}
			toastOptions={{ className: "p-toast-card" }}
			containerAriaLabel="Notifications"
		/>
	);
}

export default observer(ToasterHost);
