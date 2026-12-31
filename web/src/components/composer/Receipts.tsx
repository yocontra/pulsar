import { receiptLabel } from "../../../../src/receipt-label.ts";
import type { ReceiptRow, ReceiptState } from "../../api/types.ts";
import { useReceipts } from "../../data/hooks.ts";
import { apiErrorText } from "../../lib/api-error.ts";
import { num, RECEIPT_WORDS, sentence } from "../../lib/format.ts";
import { allReceipts } from "../../lib/receipt-pages.ts";
import { navigate } from "../../lib/router.ts";
import { toast } from "../../lib/toast.ts";

const STATE_ORDER: ReceiptState[] = [
	"replied",
	"done",
	"acked",
	"read",
	"delivered",
	"sent",
	"queued",
	"held",
	"refused",
	"nacked",
	"unknown",
	"failed",
	"expired",
	"dead",
	"withdrawn",
];

function ReceiptsImpl({
	messageId,
	total,
	expectReply,
	onResend,
	full = false,
	failuresOnly = false,
}: {
	messageId: string;
	total: number;
	expectReply: boolean;
	onResend?: (ids: string[]) => void;
	full?: boolean;
	failuresOnly?: boolean;
}) {
	const { data: r } = useReceipts(messageId);
	const counts = r?.totals ?? { queued: total };
	const n = r?.total ?? total;
	const items = r?.items ?? [];
	const failed = counts.failed ?? 0;
	const nonRepliers = n - (counts.replied ?? 0);
	// The loaded page has at most 100 receipts: an action is for all of them.
	const withAll = async (
		keep: (row: ReceiptRow) => boolean,
		act: (ids: string[]) => void,
	) => {
		if (!r) return;
		try {
			const rows = await allReceipts(messageId, r);
			act(rows.filter(keep).map((row) => row.agentId));
		} catch (err) {
			void toast(apiErrorText(err, "load the recipients"), { tone: "error" });
		}
	};
	const replies = items.filter((i) => i.state === "replied" && i.reply);

	if (n === 1 && !full && failuresOnly) {
		const one = items[0];
		if (one && receiptLabel(one) === "unconfirmed")
			return (
				<p className="send-failed" role="alert">
					Pulsar could not confirm delivery to {one.agentName}.
				</p>
			);
		if (one?.state !== "failed" && one?.state !== "refused") return null;
		return (
			<p className="send-failed" role="alert">
				<span>Not delivered to {one.agentName}</span>
				{one.state === "failed" && onResend && (
					<button
						type="button"
						className="link"
						onClick={() => onResend([one.agentId])}
					>
						Retry
					</button>
				)}
			</p>
		);
	}
	if (n === 1 && !full) {
		const one = items[0];
		return (
			<p className="receipt-line" aria-live="polite">
				<span className="r-name">{one?.agentName ?? "…"}</span>:{" "}
				<ReceiptWordsImpl row={one} />
				{one?.reply && <span className="reply">“{one.reply}”</span>}
				{one?.state === "failed" && onResend && (
					<button
						type="button"
						className="link"
						onClick={() => onResend([one.agentId])}
					>
						Retry
					</button>
				)}
			</p>
		);
	}
	const delivered =
		(counts.delivered ?? 0) + (counts.read ?? 0) + (counts.replied ?? 0);
	const cantWake = (counts.held ?? 0) + (counts.refused ?? 0);
	const nacked = items.filter((item) => item.state === "nacked");
	const legacyUnconfirmed = nacked.filter(
		(item) => receiptLabel(item) === "unconfirmed",
	).length;
	const declined = nacked.length - legacyUnconfirmed;
	const otherClosed = Math.max(0, (counts.nacked ?? 0) - nacked.length);
	const summary = [
		delivered && `${num(delivered)} delivered`,
		counts.sent && `${num(counts.sent)} handed over`,
		counts.queued && `${num(counts.queued)} waiting`,
		cantWake && `${num(cantWake)} can't be woken`,
		counts.failed && `${num(counts.failed)} failed`,
		(counts.unknown ?? 0) + legacyUnconfirmed > 0 &&
			`${num((counts.unknown ?? 0) + legacyUnconfirmed)} delivery unknown`,
		declined && `${num(declined)} declined`,
		otherClosed && `${num(otherClosed)} closed`,
		counts.withdrawn && `${num(counts.withdrawn)} withdrawn`,
		counts.expired && `${num(counts.expired)} expired`,
		counts.dead && `${num(counts.dead)} undeliverable`,
		counts.done && `${num(counts.done)} done`,
		counts.acked && `${num(counts.acked)} working`,
		expectReply && `${num(counts.replied ?? 0)} replied`,
	].filter(Boolean);
	return (
		<div className={`receipts${full ? " full" : ""}`} aria-live="polite">
			<div className="progress" role="img" aria-label={summary.join(", ")}>
				{STATE_ORDER.map((s) =>
					counts[s] ? (
						<span
							key={s}
							className={`seg-${s}`}
							style={{ width: `${(counts[s]! / Math.max(1, n)) * 100}%` }}
						/>
					) : null,
				)}
			</div>
			<p className="receipt-summary">{summary.join(" · ") || "Waiting…"}</p>
			<div className="receipt-actions">
				{failed > 0 && r && onResend && (
					<button
						type="button"
						className="ds-btn is-sm"
						onClick={() => void withAll((x) => x.state === "failed", onResend)}
					>
						Retry {num(failed)} failed
					</button>
				)}
				{expectReply && nonRepliers > 0 && r && (
					<button
						type="button"
						className="ds-btn is-sm"
						onClick={() =>
							void withAll(
								(x) => x.state !== "replied",
								(ids) => navigate({ view: "ids", ids }),
							)
						}
					>
						Message {num(nonRepliers)} non-repliers
					</button>
				)}
			</div>
			{replies.length > 0 && (
				<ul className="replies">
					{replies.slice(0, full ? 50 : 5).map((x) => (
						<li key={x.agentId}>
							<span className="r-name">{x.agentName}</span>{" "}
							<span className="muted r-machine">{x.machine}</span>
							<div className="reply">{x.reply}</div>
						</li>
					))}
				</ul>
			)}
			{full && (
				<ul className="receipt-rows">
					{items.slice(0, 100).map((x) => (
						<li key={x.agentId}>
							<span className="r-name">{x.agentName}</span>{" "}
							<span className="muted r-machine">{x.machine}</span>{" "}
							<ReceiptWordsImpl row={x} />
						</li>
					))}
				</ul>
			)}
		</div>
	);
}

function ReceiptWordsImpl({ row }: { row?: ReceiptRow }) {
	if (!row) return <span className="muted">Waiting</span>;
	const word =
		(row.state === "queued" ||
			row.state === "sent" ||
			row.state === "nacked") &&
		row.detail
			? sentence(row.detail)
			: RECEIPT_WORDS[row.state];
	return <span className={`rstate r-${row.state}`}>{word}</span>;
}

export const Receipts = ReceiptsImpl;
