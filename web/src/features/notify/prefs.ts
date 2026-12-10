/**
 * "Agent activity" settings on this device: the select (Off / Errors only / Notifications
 * only / Sound only / Notifications with sound) and the in-app switch.
 *
 * The daemon keeps them with this browser's push subscription (it sends
 * finish/fail pushes only when the mode includes notifications). A browser
 * without a subscription keeps them here only, and its select shows the
 * mode without notifications ("Off" or "Sound only") until it subscribes.
 * What this device chose wins: a new subscription (turned on from
 * "Approval alerts") gets it on the next `refresh`, and gets only error pushes before that. The daemon's copy counts only when this device
 * has none (cleared site data).
 */
import { api } from "../../api/client.ts";
import type { TurnNotifyMode } from "../../api/types.ts";
import { signal } from "../../lib/signals.ts";
import { readJsonStorage, writeJsonStorage } from "../../lib/storage.ts";

export type Mode = TurnNotifyMode;

export const MODES: ReadonlyArray<readonly [Mode, string]> = [
	["off", "Off"],
	["errors", "Errors only"],
	["notify", "Notifications only"],
	["sound", "Sound only"],
	["both", "Notifications with sound"],
];

const KEY = "pulsar.agentActivity";

function load() {
	const v = readJsonStorage<{ mode?: unknown; inApp?: unknown } | null>(
		KEY,
		null,
	);
	const selected = MODES.find(([m]) => m === v?.mode)?.[0];
	return {
		mode: selected ?? ("errors" as const),
		inApp: v?.inApp !== false,
		savedMode: selected !== undefined,
		savedInApp: typeof v?.inApp === "boolean",
	};
}

const first = load();
let { savedMode, savedInApp } = first;
/** The chosen mode (with notifications even while this browser has no subscription). */
export const mode = signal<Mode>(first.mode);
export const inApp = signal<boolean>(first.inApp);
/**
 * "Show previews on the lock screen": names and text in this browser's
 * notifications. Kept by the daemon with the subscription only.
 */
export const previews = signal<boolean>(true);
export const commandApprovals = signal(false);
/** This browser holds a push subscription on the node that served the app. */
export const subscribed = signal(false);

function save() {
	if (!savedMode && !savedInApp) return;
	writeJsonStorage(KEY, {
		...(savedMode && { mode: mode.value }),
		...(savedInApp && { inApp: inApp.value }),
	});
}

export const wantsNotifications = (m: Mode) =>
	m === "errors" || m === "notify" || m === "both";
export const wantsSound = (m: Mode) => m === "sound" || m === "both";

/** What the select shows: notifications only count with a subscription. */
export function shownMode(): Mode {
	const m = mode.value;
	if (subscribed.value || !wantsNotifications(m)) return m;
	return m === "both" ? "sound" : "off";
}

/** This browser's push endpoint, when it has a subscription. */
export async function endpoint(): Promise<string | null> {
	if (!("serviceWorker" in navigator)) return null;
	try {
		const reg = await navigator.serviceWorker.getRegistration();
		return (await reg?.pushManager?.getSubscription())?.endpoint ?? null;
	} catch {
		return null;
	}
}

/** Reads what the daemon keeps for this browser's subscription. */
export async function refresh(): Promise<void> {
	const ep = await endpoint();
	subscribed.value = false;
	if (!ep) return;
	const r = await api.pushSettings({ endpoint: ep });
	subscribed.value = r.subscribed;
	if (!r.subscribed) return;
	previews.value = r.previews !== false;
	commandApprovals.value = r.commandApprovals === true;
	const turns =
		savedMode && (!r.chosen || mode.value !== r.turns) ? mode.value : undefined;
	const inside =
		savedInApp && inApp.value !== r.inApp ? inApp.value : undefined;
	if (!savedMode) {
		mode.value = r.turns;
		savedMode = r.chosen;
	}
	if (!savedInApp) inApp.value = r.inApp;
	if (turns !== undefined || inside !== undefined) {
		await api.pushSettings({
			endpoint: ep,
			...(turns !== undefined && { turns }),
			...(inside !== undefined && { inApp: inside }),
		});
	}
	save();
}

/** Saves a change here and, with a subscription, on the daemon. */
export async function update(change: {
	mode?: Mode;
	inApp?: boolean;
	previews?: boolean;
	commandApprovals?: boolean;
}) {
	if (change.mode !== undefined) {
		mode.value = change.mode;
		savedMode = true;
	}
	if (change.inApp !== undefined) {
		inApp.value = change.inApp;
		savedInApp = true;
	}
	save();
	const ep = await endpoint();
	if (!ep) return;
	const r = await api.pushSettings({
		endpoint: ep,
		...(change.mode !== undefined ? { turns: change.mode } : {}),
		...(change.inApp !== undefined ? { inApp: change.inApp } : {}),
		...(change.previews !== undefined ? { previews: change.previews } : {}),
		...(change.commandApprovals !== undefined && {
			commandApprovals: change.commandApprovals,
		}),
	});
	subscribed.value = r.subscribed;
	if (r.subscribed) {
		previews.value = r.previews !== false;
		commandApprovals.value = r.commandApprovals === true;
	}
}
