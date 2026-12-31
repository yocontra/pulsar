import type { AttentionItem } from "../api/types.ts";
import { attentionAction, attentionType } from "../approval/attention.ts";
import { confirmAction } from "../ds/index.ts";
import { showActions } from "../lib/actions.ts";
import { showToast } from "../lib/store.ts";
import { visible } from "../lib/visible.ts";
import { openNeeds } from "./nav-actions.ts";

/** The longest request text that the Allow confirm shows in full. */
const CONFIRM_MAX = 400;

/** The command, path or URL that a permission request is about. */
export function requestText(item: AttentionItem): string | null {
	const input = (item.approval?.input ?? {}) as Record<string, unknown>;
	for (const key of [
		"command",
		"CommandLine",
		"file_path",
		"Path",
		"TargetFile",
		"AbsolutePath",
		"path",
		"url",
	]) {
		const v = input[key];
		if (typeof v === "string" && v) return v;
	}
	return null;
}

/**
 * What the Allow confirm shows: the request text, then each other input field.
 * Null when the request has no text to show.
 */
export function confirmText(item: AttentionItem): string | null {
	const text = requestText(item);
	if (!text) return null;
	const rest = Object.entries(item.approval?.input ?? {})
		.filter(([, v]) => v != null && v !== text)
		.map(([k, v]) => `${k}: ${typeof v === "string" ? v : JSON.stringify(v)}`);
	return [text, ...rest].join(" · ");
}

/**
 * A plain, pending permission request can be answered from its Inbox row.
 * Plans, questions, terminal prompts, guardrail hits and requests whose input
 * the confirm cannot show in full need the full card.
 */
export function canQuickDecide(item: AttentionItem, now = Date.now()) {
	const ap = item.approval;
	return (
		!!ap &&
		attentionType(item) === "permission" &&
		ap.state === "pending" &&
		!ap.readOnly &&
		!ap.guardrail &&
		!ap.prompt &&
		ap.expiresAt > now &&
		(confirmText(item)?.length ?? Infinity) <= CONFIRM_MAX
	);
}

/** Control characters and odd spaces shown as marks, in one plain string. */
const plain = (text: string) =>
	visible(text)
		.map((p) => (p.mark === "space" ? " " : p.text))
		.join("");

/**
 * Answers a permission request without opening it. It runs the same signed
 * decision as the card (Face ID when the request asks for it). Allow first
 * shows the whole input; when the answer cannot be sent, the card opens.
 */
export async function quickDecide(
	item: AttentionItem,
	decision: "allow-once" | "deny",
) {
	const ap = item.approval;
	if (!ap || !canQuickDecide(item)) return openNeeds(item);
	if (decision === "allow-once") {
		const ok = await confirmAction({
			title: `Allow ${ap.tool} for ${item.agent.name}?`,
			body: plain(confirmText(item) ?? item.title),
			confirmLabel: "Allow once",
		});
		if (!ok) return;
	}
	showToast(decision === "deny" ? "Denying…" : "Allowing…", "ok", 0);
	try {
		const [{ decide }, { signAndDecide }] = await Promise.all([
			import("../data/index.ts"),
			import("../data/passkey.ts"),
		]);
		const res = await decide(
			{ requestId: ap.requestId, decision, card: ap },
			signAndDecide,
		);
		showToast(
			res.approval.outcome ?? (decision === "deny" ? "Denied" : "Allowed"),
		);
	} catch (err) {
		if (err instanceof Error && err.name === "NotAllowedError")
			return showToast("Verification was cancelled. Nothing was sent.", "warn");
		// Proof on this device, proof on another machine, or an answer that
		// arrived first: the card explains each one.
		showToast("Couldn't answer from the list. The request is open.", "warn");
		openNeeds(item);
	}
}

/** Long press on a request row: the same actions as its swipe. */
export async function requestMenu(item: AttentionItem) {
	const quick = canQuickDecide(item);
	await showActions({
		header: item.agent.name,
		subHeader: item.title,
		buttons: [
			{ text: attentionAction(item), handler: () => openNeeds(item) },
			...(quick
				? [
						{
							text: "Allow once…",
							handler: () => void quickDecide(item, "allow-once"),
						},
						{
							text: "Deny",
							role: "destructive" as const,
							handler: () => void quickDecide(item, "deny"),
						},
					]
				: []),
			{ text: "Cancel", role: "cancel" as const },
		],
	});
}
