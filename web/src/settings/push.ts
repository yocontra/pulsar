import { useQuery } from "@tanstack/react-query";
import { isQuiet, nextAllowed } from "../../../src/push/policy.ts";
import { ApiError, api } from "../api/client.ts";
import type { PushSettings } from "../api/types.ts";
import { queryClient } from "../data/runtime.ts";

export type PushState =
	| "unavailable"
	| "unsupported"
	| "needs-install"
	| "denied"
	| "off"
	| "on";

// Safari on an iPad says that it is a Mac.
export const isIos = () =>
	/iPhone|iPad/.test(navigator.userAgent) ||
	(/\bMacintosh\b/.test(navigator.userAgent) && navigator.maxTouchPoints > 1);
const standalone = () =>
	matchMedia("(display-mode: standalone)").matches ||
	(navigator as Navigator & { standalone?: boolean }).standalone === true;

async function registration(): Promise<ServiceWorkerRegistration | null> {
	if (!("serviceWorker" in navigator)) return null;
	const reg = await navigator.serviceWorker.getRegistration();
	return reg ?? null;
}

export const operatorPushKey = ["operatorPushSettings"] as const;
export interface DevicePush {
	state: PushState;
	endpoint?: string;
	settings?: PushSettings;
}

async function devicePush(): Promise<DevicePush> {
	if (isIos() && !standalone()) return { state: "needs-install" };
	if (!("PushManager" in window) || !("Notification" in window))
		return { state: "unsupported" };
	if (Notification.permission === "denied") return { state: "denied" };
	const reg = await registration();
	if (!reg) return { state: "unsupported" };
	const sub = await reg.pushManager.getSubscription();
	if (!sub) return { state: "off" };
	const settings = await api
		.pushSettings({
			endpoint: sub.endpoint,
			deviceZone: Intl.DateTimeFormat().resolvedOptions().timeZone,
		})
		.catch((error) => {
			// Daemons predating quiet hours reject the deviceZone field.
			if (error instanceof ApiError && error.code === "bad_request")
				return api.pushSettings({ endpoint: sub.endpoint });
			throw error;
		});
	return {
		state: settings.subscribed ? "on" : "off",
		endpoint: sub.endpoint,
		settings,
	};
}

export function nextDelivery(
	settings: PushSettings,
	at: number,
): number | null {
	if (!settings.policy.days) return null;
	if (settings.nextSendAt !== null) return settings.nextSendAt;
	return isQuiet(settings.policy, at) ? nextAllowed(settings.policy, at) : null;
}

export function useDevicePush() {
	return useQuery(
		{
			queryKey: operatorPushKey,
			queryFn: devicePush,
			refetchInterval: (query) => {
				const data = query.state.data;
				if (!data) return 60_000;
				if (data.state !== "on" || !data.settings?.policy) return false;
				const now = Date.now();
				const due = nextDelivery(data.settings, now);
				return due && due > now ? Math.min(60_000, due - now + 100) : 60_000;
			},
		},
		queryClient,
	);
}

function keyBytes(b64u: string): Uint8Array<ArrayBuffer> {
	const s = atob(b64u.replace(/-/g, "+").replace(/_/g, "/"));
	const out = new Uint8Array(new ArrayBuffer(s.length));
	for (let i = 0; i < s.length; i++) out[i] = s.charCodeAt(i);
	return out;
}

export async function enablePush(expiredEndpoint?: string): Promise<PushState> {
	if ((await Notification.requestPermission()) !== "granted") return "denied";
	const reg = await registration();
	if (!reg) return "unsupported";
	const { publicKey } = await api.pushKey();
	let sub = await reg.pushManager.getSubscription();
	if (sub && sub.endpoint === expiredEndpoint) {
		await sub.unsubscribe();
		sub = null;
	}
	sub ??= await reg.pushManager.subscribe({
		userVisibleOnly: true,
		applicationServerKey: keyBytes(publicKey),
	});
	const json = sub.toJSON() as {
		endpoint: string;
		keys: { p256dh: string; auth: string };
	};
	try {
		await api.pushSubscribe({
			endpoint: json.endpoint,
			keys: json.keys,
			timeZone: Intl.DateTimeFormat().resolvedOptions().timeZone,
		});
	} catch (e) {
		await sub.unsubscribe().catch(() => {});
		throw e;
	}
	return "on";
}

export async function disablePush(): Promise<PushState> {
	const sub = await (await registration())?.pushManager.getSubscription();
	if (sub) {
		await api.pushUnsubscribe(sub.endpoint);
		await sub.unsubscribe();
	}
	return "off";
}
