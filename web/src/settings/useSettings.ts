import { useEffect, useState } from "react";
import { ProveCancelled, setSessionToken } from "../api/client.ts";
import type { PasskeyInfo, UserSessionInfo } from "../api/types.ts";
import {
	usePasskeys,
	useRemovePasskey,
	useRevokeSession,
	useSessions,
} from "../data/index.ts";
import { apiErrorText } from "../lib/api-error.ts";
import { hello, securityVersion, showToast } from "../lib/store.ts";
import {
	disablePush,
	enablePush,
	type PushState,
	useDevicePush,
} from "./push.ts";

export const PUSH_TEXT: Record<PushState, string> = {
	unavailable:
		"Pulsar could not check notifications for this browser. Open Settings again when you are connected.",
	unsupported: "This browser can't receive notifications.",
	"needs-install":
		"On iPhone and iPad, add Pulsar to the Home Screen (Share → Add to Home Screen), open it from there, then turn notifications on.",
	denied: "Allow notifications for this site in your browser settings.",
	off: "Turn this on to get notifications in this browser. Pulsar asks for your passkey first.",
	on: "Choose which events reach this device and when.",
};

export function useSettings() {
	const device = useDevicePush();
	const push = device.data?.state ?? (device.isError ? "unavailable" : null);
	const [busy, setBusy] = useState(false);
	const sessionsQ = useSessions();
	const keysQ = usePasskeys();
	const revokeM = useRevokeSession();
	const removeM = useRemovePasskey();
	const sessions: UserSessionInfo[] | null =
		sessionsQ.data?.sessions ?? (sessionsQ.isError ? [] : null);
	const keys: PasskeyInfo[] | null =
		keysQ.data?.items ?? (keysQ.isError ? [] : null);

	const revoke = async (s: UserSessionInfo) => {
		try {
			await revokeM.mutateAsync(s.id);
			if (s.id === hello.peek()?.session?.id) setSessionToken(null);
		} catch (e) {
			showToast(apiErrorText(e, "sign out that browser"), "warn");
		}
	};
	const version = securityVersion.value;
	const node = hello.value?.machine ?? "this machine";

	useEffect(() => {
		if (version) {
			void keysQ.refetch();
			void sessionsQ.refetch();
		}
	}, [version]);

	const expired = device.data?.settings?.subscribed === false;
	useEffect(() => {
		if (expired)
			showToast(
				"Turn notifications back on to renew this device’s subscription.",
				"warn",
			);
	}, [expired]);

	const removeNow = async (k: PasskeyInfo) => {
		try {
			await removeM.mutateAsync(k.id);
		} catch (e) {
			showToast(apiErrorText(e, "remove that device"), "warn");
		}
	};

	const togglePush = async () => {
		setBusy(true);
		try {
			if (push === "on") await disablePush();
			else await enablePush(expired ? device.data?.endpoint : undefined);
		} catch (e) {
			showToast(
				e instanceof ProveCancelled
					? "Not confirmed, so notifications didn't change."
					: apiErrorText(e, "change notifications"),
				"warn",
			);
		} finally {
			await device.refetch();
			setBusy(false);
		}
	};

	return {
		keys,
		push,
		busy,
		sessions,
		// `keys` and `sessions` are [] after a failed load; these say why.
		keysFailed: keysQ.isError && !keysQ.data,
		sessionsFailed: sessionsQ.isError && !sessionsQ.data,
		retryKeys: () => keysQ.refetch(),
		retrySessions: () => sessionsQ.refetch(),
		revoke,
		node,
		removeNow,
		togglePush,
	};
}
