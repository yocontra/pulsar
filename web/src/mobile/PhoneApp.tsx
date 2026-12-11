import { DESKTOP_LAYOUT } from "../lib/layout.ts";
import "./ionic.css";
import "../styles/ionic-theme.css";
import "./theme.css";
import "./ui/konsta.css";
import "./ui/ui.css";
import "./posture.css";
import { defineCustomElement as defineRippleEffect } from "@ionic/core/components/ion-ripple-effect.js";
import { KonstaProvider } from "konsta/react";
import { useEffect } from "react";
import { Toasts } from "../components/Toasts.tsx";
import { lazy } from "../lib/lazy.tsx";
import { route, seatHome } from "../lib/router.ts";
import { effect, observer } from "../lib/signals.ts";
import { failure, hello, toast } from "../lib/store.ts";
import { toast as showToast } from "../lib/toast.ts";
import { withLazyIonCss } from "./ionCss.ts";
import { IonApp, setupIonicReact } from "./ionic.ts";
import { prefetchIonicLazy } from "./lazyIonic.ts";
import { preloadPages } from "./pages.tsx";
import { mode } from "./platform.ts";
import { PhoneNav } from "./stack.tsx";
import { ActionsHost } from "./ui/ActionsHost.tsx";
import { TabBar } from "./ui/TabBar.tsx";

setupIonicReact({
	mode,
	swipeBackEnabled: true,
	hardwareBackButton: false,
});
defineRippleEffect();
document.documentElement.dataset.platform = "phone";
seatHome();
document.documentElement.classList.add(mode === "md" ? "k-material" : "k-ios");

const desktop = matchMedia(DESKTOP_LAYOUT);
desktop.addEventListener("change", () => {
	if (desktop.matches) location.reload();
});

const Overlays = lazy<object>(
	withLazyIonCss(() => import("./Overlays.tsx")),
	() => <></>,
	{ layer: true },
);
const Screens = lazy<{ kind: "failure" | "first-run" }>(
	withLazyIonCss(() => import("./StatusScreens.tsx")),
);

function useToasts() {
	useEffect(
		() =>
			effect(() => {
				const t = toast.value;
				if (!t) return;
				void showToast(t.text, {
					...(t.tone === "warn" ? { tone: "warning" as const } : {}),
					duration: t.duration,
					id: "status",
				});
			}),
		[],
	);
}

function PhoneAppImpl() {
	useToasts();
	useEffect(() => {
		const defer =
			globalThis.requestIdleCallback ?? ((fn: () => void) => setTimeout(fn, 0));
		const t = setTimeout(
			() =>
				defer(() => {
					prefetchIonicLazy();
					preloadPages();
				}),
			400,
		);
		return () => clearTimeout(t);
	}, []);
	const f = failure.value;
	const h = hello.value;
	const body = f ? (
		<Screens kind="failure" />
	) : h && h.agents === 0 && route.value.view === "home" ? (
		<Screens kind="first-run" />
	) : (
		<>
			<PhoneNav />
			<TabBar />
			<Overlays />
			<ActionsHost />
			<Toasts mobile />
		</>
	);
	return (
		<KonstaProvider theme={mode === "md" ? "material" : "ios"} dark>
			<IonApp>{body}</IonApp>
		</KonstaProvider>
	);
}

export default observer(PhoneAppImpl);
