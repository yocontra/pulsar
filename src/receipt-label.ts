/** Receipt states that mean "it got there, or will on its own". */
const FINE_RECEIPT_STATES = new Set([
	"queued",
	"sent",
	"delivered",
	"read",
	"replied",
	"acked",
	"done",
]);

/** A lost handoff confirmation is terminal because a retry could send twice. */
export const OFFLINE_INBOX_DETAIL =
	"agent is offline; queued in its inbox until it comes back online";
export const OFFLINE_HELD_DETAIL =
	"agent is offline; held in its inbox until it accepts messages";

export function isOfflineInboxDetail(
	detail: string | null | undefined,
): boolean {
	return (
		detail === OFFLINE_INBOX_DETAIL ||
		detail === OFFLINE_HELD_DETAIL ||
		(typeof detail === "string" && detail.startsWith("agent is offline;"))
	);
}

export function receiptLabel(receipt: {
	state: string;
	detail?: string | null;
}): string {
	if (receipt.state === "unknown") return "unconfirmed";
	if (
		["nacked", "failed", "refused"].includes(receipt.state) &&
		/^(?:Delivery unknown:|Dirac did not confirm the whisper\. Delivery is unknown\.|Pi could no longer confirm the message; delivery is unknown$)/i.test(
			receipt.detail ?? "",
		)
	)
		return "unconfirmed";
	return receipt.state;
}

/** Tally receipts by normalized label and collect ones needing attention. */
export function summarizeReceipts<
	T extends { state: string; detail?: string | null },
>(receipts: readonly T[]) {
	const counts = new Map<string, number>();
	const bad: T[] = [];
	const labels: string[] = [];
	for (const r of receipts) {
		const label = receiptLabel(r);
		labels.push(label);
		counts.set(label, (counts.get(label) ?? 0) + 1);
		if (!FINE_RECEIPT_STATES.has(label)) bad.push(r);
	}
	return { counts, bad, labels };
}
