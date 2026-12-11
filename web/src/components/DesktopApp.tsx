import { route } from "../lib/router.ts";
import { observer } from "../lib/signals.ts";
import { failure, hello, streamState, toast } from "../lib/store.ts";
import {
	FailureScreen,
	FirstRun,
	Help,
	Palette,
	QrModal,
	SettingsModal,
	showHelp,
	showPalette,
	showQr,
	showSettings,
} from "./chrome.tsx";
import Desktop from "./DesktopLayout.tsx";
import { ShellSkeleton } from "./desktop/ShellSkeleton.tsx";

function DesktopAppImpl() {
	const f = failure.value;
	const h = hello.value;
	if (f) return <FailureScreen kind={f.kind} detail={f.detail} />;
	if (!h) return <ShellSkeleton />;
	return (
		<>
			{h.agents === 0 && route.value.view === "home" ? (
				<FirstRun onQr={() => (showQr.value = true)} />
			) : (
				<Desktop />
			)}
			{streamState.value === "retrying" ? (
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
			{showSettings.value && (
				<SettingsModal onClose={() => (showSettings.value = false)} />
			)}
			{showPalette.value && (
				<Palette onClose={() => (showPalette.value = false)} />
			)}
		</>
	);
}

export default observer(DesktopAppImpl);
