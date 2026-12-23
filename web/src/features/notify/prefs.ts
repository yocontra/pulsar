import {
	TURN_NOTIFY_MODES,
	type TurnNotifyMode,
} from "../../../../src/http/wire/auth-push.ts";
import { api } from "../../api/client.ts";
import { signal } from "../../base/signals.ts";
import { readJsonStorage, writeJsonStorage } from "../../base/storage.ts";

const KEY = "pulsar.agentActivity";

function load() {
	const v = readJsonStorage<{ mode?: unknown; inApp?: unknown } | null>(
		KEY,
		null,
	);
	const selected = TURN_NOTIFY_MODES.find((m) => m === v?.mode);
	return {
		mode: selected ?? ("errors" as const),
		inApp: v?.inApp !== false,
		savedMode: selected !== undefined,
		savedInApp: typeof v?.inApp === "boolean",
	};
}

const first = load();
let { savedMode, savedInApp } = first;
export const mode = signal<TurnNotifyMode>(first.mode);
export const inApp = signal<boolean>(first.inApp);
function save() {
	if (!savedMode && !savedInApp) return;
	writeJsonStorage(KEY, {
		...(savedMode && { mode: mode.value }),
		...(savedInApp && { inApp: inApp.value }),
	});
}

export const wantsSound = (m: TurnNotifyMode) => m === "sound" || m === "both";

export async function endpoint(): Promise<string | null> {
	if (!("serviceWorker" in navigator)) return null;
	try {
		const reg = await navigator.serviceWorker.getRegistration();
		return (await reg?.pushManager?.getSubscription())?.endpoint ?? null;
	} catch {
		return null;
	}
}

export async function refresh(): Promise<void> {
	const ep = await endpoint();
	if (!ep) return;
	// Read the policy first. Older daemons reject unknown settings fields.
	const r = await api.pushSettings({ endpoint: ep });
	if (!r.subscribed) return;
	if (!savedMode) {
		mode.value = r.turns;
		savedMode = r.chosen;
	}
	if (!savedInApp) inApp.value = r.inApp;
	const zone = Intl.DateTimeFormat().resolvedOptions().timeZone;
	const followZone = r.policy?.followDevice;
	const syncToasts = savedInApp && inApp.value !== r.inApp;
	if (followZone || syncToasts) {
		await api.pushSettings({
			endpoint: ep,
			...(followZone && { deviceZone: zone }),
			...(syncToasts && { inApp: inApp.value }),
		});
	}
	save();
}

export async function update(change: { sound?: boolean; inApp?: boolean }) {
	if (change.sound !== undefined) {
		mode.value = change.sound ? "sound" : "off";
		savedMode = true;
	}
	if (change.inApp !== undefined) {
		inApp.value = change.inApp;
		savedInApp = true;
	}
	save();
	if (change.inApp === undefined) return;
	const ep = await endpoint();
	if (ep) await api.pushSettings({ endpoint: ep, inApp: change.inApp });
}
