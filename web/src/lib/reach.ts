import { readStorage, writeStorage } from "../base/storage.ts";

declare global {
	interface Window {
		__pulsarReach?: () => Promise<boolean>;
		__pulsarWhenBack?: (go: () => void) => void;
		__pulsarReload?: () => void;
	}
}

const KEY = "pulsar.machine";

export const reachable = (): Promise<boolean> =>
	window.__pulsarReach?.() ?? Promise.resolve(true);

export function reloadApp() {
	if (window.__pulsarReload) window.__pulsarReload();
	else location.reload();
}

export function rememberMachine(name: string) {
	writeStorage(KEY, name);
}

export function offlineCopy(phone: boolean) {
	const m = readStorage(KEY) ?? "";
	return {
		title: `Can't ${phone ? "Reach" : "reach"} ${m || (phone ? "Your Machines" : "your pool")}`,
		body: `Check that ${phone ? "the Tailscale app" : "Tailscale"} is on, then try again.`,
	};
}
