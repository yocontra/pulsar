import { useEffect } from "react";
import {
	baseRoute,
	closeLayerRoute,
	isSearchRoute,
	openSettings,
} from "../lib/layer-route.ts";
import { lazy } from "../lib/lazy.tsx";
import { route } from "../lib/router.ts";
import { observer } from "../lib/signals.ts";
import {
	failure,
	hello,
	offlineView,
	streamState,
	toast,
} from "../lib/store.ts";
import {
	FailureScreen,
	FirstRun,
	Help,
	Palette,
	QrModal,
	showHelp,
	showPalette,
	showQr,
	showSettings,
} from "./chrome.tsx";
import Desktop from "./DesktopLayout.tsx";
import { ShellSkeleton } from "./desktop/ShellSkeleton.tsx";

// The route holds the open section (`#/settings/<section>`). The section id
// is the phone's id: the desktop id without its "set-" prefix.
const SettingsModal = lazy<{
	onClose: () => void;
	section?: string;
	onSection?: (section: string) => void;
}>(
	() => import("../settings/Settings.tsx"),
	() => <span hidden />,
	{ layer: true },
);

function DesktopAppImpl() {
	const r = route.value;
	const wantSettings = showSettings.value;
	// Older callers set the signal. The route is the one source of truth.
	useEffect(() => {
		if (!wantSettings) return;
		showSettings.value = false;
		openSettings();
	}, [wantSettings]);
	// `#/search` and `#/ask` open the palette once, over the page behind.
	const search = isSearchRoute(r);
	useEffect(() => {
		if (!search) return;
		showPalette.value = true;
		closeLayerRoute();
	}, [search]);
	const f = offlineView() ? null : failure.value;
	const h = hello.value;
	if (f) return <FailureScreen kind={f.kind} detail={f.detail} />;
	if (!h) return <ShellSkeleton view={r.view} />;
	return (
		<>
			{h.agents === 0 && baseRoute.value.view === "home" ? (
				<FirstRun onQr={() => (showQr.value = true)} />
			) : (
				<Desktop />
			)}
			{streamState.value === "retrying" && !offlineView() ? (
				<div className="toast" role="status">
					Reconnecting…
				</div>
			) : (
				toast.value && (
					<div className={`toast t-${toast.value.tone}`} role="status">
						{toast.value.text}
					</div>
				)
			)}
			{showQr.value && <QrModal onClose={() => (showQr.value = false)} />}
			{showHelp.value && <Help onClose={() => (showHelp.value = false)} />}
			{r.view === "settings" && (
				<SettingsModal
					onClose={closeLayerRoute}
					section={r.section}
					onSection={openSettings}
				/>
			)}
			{showPalette.value && (
				<Palette onClose={() => (showPalette.value = false)} />
			)}
		</>
	);
}

export default observer(DesktopAppImpl);
