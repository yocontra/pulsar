import { ConfirmHost } from "./components/ui/ConfirmHost.tsx";
import { ConnectionNotice } from "./components/ui/connection-notice.tsx";
import { lastLive } from "./lib/last-live.ts";
import { DESKTOP_LAYOUT } from "./lib/layout.ts";
import { lazy } from "./lib/lazy.tsx";
import { documentTitle } from "./lib/route-title.ts";
import { route } from "./lib/router.ts";
import { effect, observer, signal } from "./lib/signals.ts";
import { offlineView, retry } from "./lib/store.ts";
import { proveAsk } from "./prove/state.ts";

function BootShell() {
	return (
		<div className="boot-shell st st-boot" aria-busy="true">
			<span className="st-mark is-busy" aria-hidden="true">
				<img src="/icon.svg" alt="" width={64} height={64} />
			</span>
			<p className="st-text boot-text">Loading Pulsar…</p>
		</div>
	);
}
const Desktop = lazy(() => import("./desktop/DesktopApp.tsx"), BootShell);
const Mobile = lazy<object>(
	() =>
		Promise.all([
			import("./mobile/PhoneApp.tsx"),
			import("./mobile-ui/ionCss.ts").then((m) => m.loadEagerIonCss()),
		]).then(([m]) => m),
	BootShell,
);

const mq = matchMedia(DESKTOP_LAYOUT);
const isDesktop = signal(mq.matches);
mq.addEventListener("change", () => {
	if (mq.matches) delete document.documentElement.dataset.platform;
	isDesktop.value = mq.matches;
});

// Keep the unread count that features/notify puts in front of the title.
const COUNT_PREFIX = /^\(\d+\+?\) /;
effect(() => {
	const prefix = document.title.match(COUNT_PREFIX)?.[0] ?? "";
	document.title = prefix + documentTitle(route.value);
});

const ProveSheet = lazy<{ mobile: boolean }>(
	() => import("./prove/ProveSheet.tsx"),
	undefined,
	{ layer: true },
);

function AppImpl() {
	return (
		<>
			{isDesktop.value ? <Desktop /> : <Mobile />}
			{isDesktop.value && <ConfirmHost />}
			{offlineView() && (
				<ConnectionNotice
					className="offline-notice"
					state="offline"
					updatedAt={lastLive()}
					onRetry={retry}
				/>
			)}
			{proveAsk.value && <ProveSheet mobile={!isDesktop.value} />}
		</>
	);
}

export const App = observer(AppImpl);
