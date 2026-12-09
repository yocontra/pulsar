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
