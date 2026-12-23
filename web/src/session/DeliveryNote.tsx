import { useState } from "react";
import { receiptLabel } from "../../../src/receipt-label.ts";
import { sendConfirmed } from "../components/Composer.tsx";
import { useLive } from "../data/hooks.ts";
import { defs } from "../data/queries.ts";
import { apiErrorText } from "../lib/api-error.ts";
import { RECEIPT_WORDS } from "../lib/format.ts";
import { noteSent, sentHere } from "../lib/sent.ts";

const WORD: Record<string, string> = {
	queued: "Queued",
	sent: "Sent",
	delivered: "Delivered",
	read: "Read",
	replied: "Replied",
	held: "Held",
	refused: "Not delivered",
	failed: "Not delivered",
};

const NEEDS_STATUS = new Set([
	"queued",
	"sent",
	"held",
	"failed",
	"refused",
	"nacked",
	"unknown",
	"expired",
	"withdrawn",
]);

export function DeliveryNote({
	messageId,
	latest,
}: {
	messageId: string;
	latest: boolean;
}) {
	const [retrying, setRetrying] = useState(false);
	const [retried, setRetried] = useState(false);
	const [retryError, setRetryError] = useState("");
	const mine = sentHere(messageId);
	const { data: r } = useLive(defs.receipts(messageId), { enabled: mine });
	if (!r)
		return mine && latest ? (
			<p className="ds-delivery" aria-live="polite" data-state="sent">
				Sent
			</p>
		) : null;
	if (r.total !== 1) return null;
	const one = r.items[0];
	if (!one) return null;
	const label = receiptLabel(one);
	const bad = ["failed", "refused", "unknown", "nacked", "expired"].includes(
		one.state,
	);
	if (
		!latest &&
		!NEEDS_STATUS.has(one.state) &&
		!(
			r.message.expectReply &&
			["delivered", "read", "acked"].includes(one.state)
		)
	)
		return null;
	return (
		<p
			className={`ds-delivery${bad ? " is-failed" : ""}`}
			aria-live="polite"
			data-state={one.state}
		>
			{label === "unconfirmed"
				? "Delivery unknown"
				: (WORD[one.state] ?? RECEIPT_WORDS[one.state])}
			{retryError && <span role="alert"> {retryError}</span>}
			{one.state === "failed" && (
				<button
					type="button"
					disabled={retrying || retried}
					onClick={() => {
						setRetrying(true);
						setRetryError("");
						void sendConfirmed({
							ids: [one.agentId],
							body: r.message.body,
							imageRefs: r.message.imageRefs,
							priority: r.message.priority,
							expectReply: r.message.expectReply,
						})
							.then((result) => {
								if (!result.messageId)
									throw new Error("Pulsar could not confirm the retry.");
								noteSent(result.messageId);
								setRetried(true);
							})
							.catch((error: unknown) =>
								setRetryError(apiErrorText(error, "send it again")),
							)
							.finally(() => setRetrying(false));
					}}
				>
					{retried ? "Retried" : retrying ? "Retrying…" : "Retry"}
				</button>
			)}
		</p>
	);
}
