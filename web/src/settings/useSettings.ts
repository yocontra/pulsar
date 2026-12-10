import { useEffect, useState } from "react";
import { ApiError, ProveCancelled, setSessionToken } from "../api/client.ts";
import type { PasskeyInfo, UserSessionInfo } from "../api/types.ts";
import {
	usePasskeys,
	useRemovePasskey,
	useRevokeSession,
	useSessions,
} from "../data/index.ts";
import { hello, securityVersion, showToast } from "../lib/store.ts";
import { disablePush, enablePush, type PushState, pushState } from "./push.ts";

export const PUSH_TEXT: Record<PushState, string> = {
	unsupported: "This browser can't receive notifications.",
	"needs-install":
		"On iPhone and iPad, add Pulsar to the Home Screen (Share → Add to Home Screen), open it from there, then turn notifications on.",
	denied:
		"Notifications are blocked for this site. Allow them in the browser's settings.",
	off: "Get a notification when an agent needs your approval, with the agent's name and what it wants to do. Turning it on asks you to prove you're human.",
	on: "On: this browser gets a notification when an agent on this machine needs your approval.",
};

/** Settings state: passkeys, notifications, confirmed browsers. */
export function useSettings() {
	const [push, setPush] = useState<PushState | null>(null);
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
			showToast(
				e instanceof ApiError ? e.message : "Could not sign out",
				"warn",
			);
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

	useEffect(() => {
		pushState()
			.then(setPush)
			.catch(() => setPush("unsupported"));
	}, []);

	/** The passkey whose Remove was pressed once: a second press removes it. */
	const [arming, setArming] = useState<string | null>(null);
	const remove = async (k: PasskeyInfo) => {
		if (arming !== k.id) {
			setArming(k.id);
			return;
		}
		await removeNow(k);
	};

	/** Remove without the two-press arm (the phone confirms in an action sheet). */
	const removeNow = async (k: PasskeyInfo) => {
		setArming(null);
		try {
			await removeM.mutateAsync(k.id);
		} catch (e) {
			showToast(
				e instanceof ApiError ? e.message : "Could not remove it",
				"warn",
			);
		}
	};

	/** On or off; either takes a proven device (Prove Human opens when needed). */
	const togglePush = async () => {
		setBusy(true);
		try {
			setPush(push === "on" ? await disablePush() : await enablePush());
		} catch (e) {
			showToast(
				e instanceof ProveCancelled
					? "Not proven, so notifications didn't change."
					: e instanceof ApiError
						? e.message
						: "Could not change notifications",
				"warn",
			);
			setPush(await pushState().catch(() => "unsupported" as const));
		}
		setBusy(false);
	};

	return {
		keys,
		push,
		busy,
		sessions,
		revoke,
		node,
		arming,
		remove,
		removeNow,
		togglePush,
	};
}
