import "sonner/dist/styles.css";
import "../styles/toasts.css";
import { useEffect } from "react";
import { Toaster, toast } from "sonner";
import { route } from "../lib/router.ts";
import { observer } from "../lib/signals.ts";
import { toasterReady } from "../lib/toast.ts";

function ToasterHost({ mobile }: { mobile: boolean }) {
	useEffect(() => toasterReady(toast), []);
	const page = route.value;
	const conversation =
		page.view === "approval" ||
		page.view === "agent" ||
		page.view === "subagent";
	return (
		<Toaster
			className="p-toaster"
			position={
				mobile
					? conversation
						? "top-center"
						: "bottom-center"
					: "bottom-right"
			}
			theme="light"
			mobileOffset={{ bottom: 88, top: "calc(var(--sat, 0px) + 56px)" }}
			toastOptions={{ className: "p-toast-card" }}
			containerAriaLabel="Notifications"
		/>
	);
}

export default observer(ToasterHost);
