import { DESKTOP_LAYOUT } from "../lib/layout.ts";
import "./ionic.css";
import "../styles/ionic-theme.css";
import "./theme.css";
import "../mobile-ui/konsta.css";
import "../mobile-ui/ui.css";
import "./posture.css";
import { defineCustomElement as defineRippleEffect } from "@ionic/core/components/ion-ripple-effect.js";
import { KonstaProvider } from "konsta/react";
import { useEffect } from "react";
import { effect, observer } from "../base/signals.ts";
import { Toasts } from "../components/Toasts.tsx";
import { lazy } from "../lib/lazy.tsx";
import { route, seatHome } from "../lib/router.ts";
import { failure, hello, offlineView, toast } from "../lib/store.ts";
import { toast as showToast } from "../lib/toast.ts";
import { ActionsHost } from "../mobile-ui/ActionsHost.tsx";
import { withLazyIonCss } from "../mobile-ui/ionCss.ts";
import { IonApp, setupIonicReact } from "../mobile-ui/ionic.ts";
import { prefetchIonicLazy } from "../mobile-ui/lazyIonic.ts";
import { mode } from "../mobile-ui/platform.ts";
import { preloadPages } from "./pages.tsx";
import { PhoneNav } from "./stack.tsx";
import { TabBar } from "./TabBar.tsx";

setupIonicReact({
	mode,
	swipeBackEnabled: true,
	hardwareBackButton: false,
});
defineRippleEffect();
void import("./haptics.ts").then((m) => m.enableHaptics()).catch(() => {});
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
const AlertBanner = lazy<object>(
	() => import("./AgentAlertBanner.tsx"),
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
					void import("./AgentWall.tsx").catch(() => {});
					prefetchIonicLazy();
					preloadPages();
				}),
			400,
		);
		return () => clearTimeout(t);
	}, []);
	const f = offlineView() ? null : failure.value;
	const h = hello.value;
	const body = f ? (
		<Screens kind="failure" />
	) : h && h.agents === 0 && route.value.view === "home" ? (
		<Screens kind="first-run" />
	) : (
		<>
			<PhoneNav />
			<TabBar />
			<AlertBanner />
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
