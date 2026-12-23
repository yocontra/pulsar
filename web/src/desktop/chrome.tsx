import type { FailureKind } from "../api/client.ts";
import { signal } from "../base/signals.ts";
import { lazy } from "../lib/lazy.tsx";

const none = () => <span hidden />;
const LAYER = { layer: true };

export const SessionView = lazy(() => import("../session/SessionView.tsx"));
export const Builder = lazy(
	() => import("../builder/Builder.tsx"),
	none,
	LAYER,
);
export const ApprovalCard = lazy(() => import("../approval/ApprovalCard.tsx"));
export const Palette = lazy(() => import("./Palette.tsx"), none, LAYER);
export const ScopeView = lazy<{ id: string; mobile: boolean }>(() =>
	import("../shell/ScopeView.tsx").then((m) => ({ default: m.ScopeView })),
);
export const IdsView = lazy<{ ids: string[]; mobile: boolean }>(() =>
	import("../shell/ScopeView.tsx").then((m) => ({ default: m.IdsView })),
);
export const screens = () => import("./Screens.tsx");
export const FailureScreen = lazy<{ kind: FailureKind; detail?: string }>(() =>
	screens().then((m) => ({ default: m.FailureScreen })),
);
export const FirstRun = lazy<{ onQr: () => void }>(() =>
	screens().then((m) => ({ default: m.FirstRun })),
);
export const NeedsList = lazy<{ mobile: boolean }>(() =>
	screens().then((m) => ({ default: m.NeedsList })),
);
export const Help = lazy<{ onClose: () => void }>(
	() => screens().then((m) => ({ default: m.Help })),
	none,
	LAYER,
);
export const QrModal = lazy<{ onClose: () => void }>(
	() => import("../qr/QrModal.tsx"),
	none,
	LAYER,
);

export const SettingsModal = lazy<{
	onClose: () => void;
	section?: string;
	onSection?: (id: string) => void;
}>(() => import("./Settings.tsx"), none, LAYER);

export const showQr = signal(false);
export const showSettings = signal(false);
export const showHelp = signal(false);
export const showPalette = signal(false);
