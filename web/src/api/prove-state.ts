import { signal } from "../base/signals.ts";

export type ProveReason =
	| "approve"
	| "stop"
	| "send"
	| "notifications"
	| "remove"
	| "signout"
	| "share"
	| "read"
	| "act"
	| "control"
	| "manual";

export type ProveResult = "proven" | "skipped" | "cancelled";

export interface ProveAsk {
	reason: ProveReason;
	allowSkip: boolean;
	resolve: Array<(result: ProveResult) => void>;
}

export const proveAsk = signal<ProveAsk | null>(null);

export const proven = signal(false);

export function proveHuman(
	reason: ProveReason = "manual",
	opts: { allowSkip?: boolean } = {},
): Promise<ProveResult> {
	return new Promise((resolve) => {
		const open = proveAsk.peek();
		if (open) {
			open.resolve.push(resolve);
			return;
		}
		proveAsk.value = {
			reason,
			allowSkip: opts.allowSkip === true,
			resolve: [resolve],
		};
	});
}

export function closeProve(result: ProveResult) {
	const open = proveAsk.peek();
	proveAsk.value = null;
	for (const r of open?.resolve ?? []) r(result);
}

const SKIP_KEY = "pulsar.sendUnproven";

export const skippedForSends = signal(
	(() => {
		try {
			return sessionStorage.getItem(SKIP_KEY) === "1";
		} catch {
			return false;
		}
	})(),
);

export function skipProofForSends() {
	skippedForSends.value = true;
	try {
		sessionStorage.setItem(SKIP_KEY, "1");
	} catch {}
}

function openFromHash() {
	if (location.hash !== "#/prove") return;
	history.replaceState(history.state, "", location.pathname);
	void proveHuman("manual");
}
if (typeof location !== "undefined") {
	openFromHash();
	addEventListener("hashchange", openFromHash);
}
