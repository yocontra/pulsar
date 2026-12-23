import { api } from "../../api/client.ts";
import type {
	ReceiptState,
	SendRequest,
	SendResult,
	Wake,
} from "../../api/types.ts";
import { apiErrorText } from "../../lib/api-error.ts";
import { num, plural } from "../../lib/format.ts";
import { Layer } from "../desktop/Layer.tsx";

export type Tier = "direct" | "inline" | "dialog";

export function tierFor(
	total: number,
	machines: number,
	everyone: boolean,
): Tier {
	if (everyone || total >= 250) return "dialog";
	if (total <= 1) return "direct";
	if (total <= 25 && machines <= 1) return "inline";
	return "dialog";
}

export function confirmTier(
	dry: SendResult,
	drift: boolean,
	everyone: boolean,
): Tier {
	const tier = tierFor(dry.total, dry.machines, everyone);
	return drift && tier === "direct" ? "inline" : tier;
}

export async function sendConfirmed(
	req: SendRequest,
	send: (r: SendRequest) => Promise<SendResult> = (r) => api.send(r),
): Promise<SendResult> {
	const { clientId: _first, ...fresh } = req;
	const r = await send(fresh);
	if (r.reconfirm === "confirm" && r.resolveToken)
		return send({ ...fresh, resolveToken: r.resolveToken });
	return r;
}

export function resendFollowUp(
	req: SendRequest,
	ids: string[],
	onSent: (sent: { id: string; req: SendRequest; total: number }) => void,
) {
	return sendConfirmed({
		...req,
		to: undefined,
		ids,
		resolveToken: undefined,
	}).then((r) => {
		if (r.messageId)
			onSent({ id: r.messageId, req: { ...req, ids }, total: r.total });
	});
}

export async function preflightSend(opts: {
	req: SendRequest;
	everyone: boolean;
	isCurrent: () => boolean;
	onEmpty: () => void;
	onDirect: (preview: SendResult) => Promise<void> | void;
	onConfirm: (preview: SendResult) => void;
	onError: (message: string) => void;
}): Promise<void> {
	try {
		const preview = await api.send({ ...opts.req, dryRun: true });
		if (!opts.isCurrent()) return;
		if (!preview.total) opts.onEmpty();
		else if (
			tierFor(preview.total, preview.machines, opts.everyone) === "direct"
		)
			await opts.onDirect(preview);
		else opts.onConfirm(preview);
	} catch (err) {
		if (opts.isCurrent())
			opts.onError(apiErrorText(err, "check the recipients"));
	}
}

export interface LinkedPrompt {
	text: string;
	pending: boolean;
}

export function DeepLinkBanner({
	notice,
	onChange,
	onDismiss,
}: {
	notice: LinkedPrompt;
	onChange: (change: (value: string) => string) => void;
	onDismiss: () => void;
}) {
	const { pending, text } = notice;
	const btnCls = "ds-btn is-sm px-3 rounded-lg font-semibold";
	return (
		<div className="composer-deeplink" role="status" data-deeplink-banner>
			<span>
				{pending ? "Text from link" : "Review the linked text before sending."}
			</span>
			{pending && <blockquote dir="auto">{text}</blockquote>}
			<div>
				<button
					type="button"
					className={btnCls}
					onClick={() => {
						onChange((value) => {
							if (!pending) return value === text ? "" : value;
							return value ? `${value}\n\n${text}` : text;
						});
						onDismiss();
					}}
				>
					{pending ? "Add to draft" : "Clear"}
				</button>
				<button type="button" className={btnCls} onClick={onDismiss}>
					Dismiss
				</button>
			</div>
		</div>
	);
}

export function reconfirmText(r: SendResult) {
	if (r.reconfirm === "stale_token")
		return `Check the recipients again to renew confirmation for ${plural(r.total, "agent")}.`;
	if (r.reconfirm === "confirm")
		return `The daemon wants a confirmation for ${plural(r.total, "agent")}.`;
	return `The recipients changed by more than 5% since you checked: now ${plural(r.total, "agent")}.`;
}

function WakeSummaryImpl({
	counts,
}: {
	counts: Partial<Record<Wake | ReceiptState, number>>;
}) {
	const order: Wake[] = ["wakes", "inbox-only", "held", "refuses", "queued"];
	const words: Record<Wake, string> = {
		wakes: "wake now",
		"inbox-only": "to inbox",
		held: "held",
		refuses: "refuse",
		queued: "queued",
	};
	const parts = order
		.filter((k) => counts[k])
		.map((k) => `${num(counts[k]!)} ${words[k]}`);
	if (!parts.length) return null;
	return <span className="wake-summary">{parts.join(" · ")}</span>;
}

function ConfirmDialogImpl({
	result,
	drift,
	everyone,
	onCancel,
	onConfirm,
}: {
	result: SendResult;
	drift: boolean;
	everyone: boolean;
	onCancel: () => void;
	onConfirm: () => void;
}) {
	return (
		<Layer
			title="Confirm broadcast"
			hideTitle
			role="alertdialog"
			onClose={onCancel}
			className="d-confirm confirm-dialog"
			initialFocus={() => {}}
		>
			<div className="d-confirm-body">
				<h2>
					Send to {plural(result.total, "agent")} on{" "}
					{plural(result.machines, "machine")}?
				</h2>
				{drift && <p className="warn">{reconfirmText(result)}</p>}
				{everyone && <p className="warn">This is everyone in the pool.</p>}
				<p>
					<WakeSummaryImpl counts={result.counts} />
				</p>
				<table className="breakdown">
					<tbody>
						{result.breakdown.slice(0, 8).map((b) => (
							<tr key={b.machine}>
								<td>{b.machine}</td>
								<td className="num">{num(b.count)}</td>
							</tr>
						))}
						{result.breakdown.length > 8 && (
							<tr>
								<td className="muted">
									{plural(result.breakdown.length - 8, "more machine")}
								</td>
								<td className="num">
									{num(
										result.breakdown.slice(8).reduce((s, b) => s + b.count, 0),
									)}
								</td>
							</tr>
						)}
					</tbody>
				</table>
			</div>
			<div className="d-pop-foot">
				<button type="button" className="ds-btn" onClick={onCancel}>
					Cancel
				</button>
				<button type="button" className="ds-btn is-primary" onClick={onConfirm}>
					Send to {num(result.total)}
				</button>
			</div>
		</Layer>
	);
}

export const WakeSummary = WakeSummaryImpl;
export const ConfirmDialog = ConfirmDialogImpl;

export function SendConfirm({
	dry,
	drift,
	everyone,
	onCancel,
	onConfirm,
	inlineClassName = "confirm-inline",
	cancelClassName = "ds-btn",
	confirmClassName = "ds-btn is-primary",
	wakeSummary = true,
	spacer = false,
	confirmFirst = true,
}: {
	dry: SendResult | null;
	drift: boolean;
	everyone: boolean;
	onCancel: () => void;
	onConfirm: () => void;
	inlineClassName?: string;
	cancelClassName?: string;
	confirmClassName?: string;
	wakeSummary?: boolean;
	spacer?: boolean;
	confirmFirst?: boolean;
}) {
	if (!dry) return null;
	const tier = confirmTier(dry, drift, everyone);
	if (tier === "dialog") {
		return (
			<ConfirmDialog
				result={dry}
				drift={drift}
				everyone={everyone}
				onCancel={onCancel}
				onConfirm={onConfirm}
			/>
		);
	}
	if (tier !== "inline") return null;
	const cancelBtn = (
		<button type="button" className={cancelClassName} onClick={onCancel}>
			Cancel
		</button>
	);
	const confirmBtn = (
		<button type="button" className={confirmClassName} onClick={onConfirm}>
			Confirm send to {num(dry.total)}
		</button>
	);
	return (
		<div
			className={inlineClassName}
			role="alertdialog"
			aria-label="Confirm send"
		>
			{drift && <p className="warn">{reconfirmText(dry)}</p>}
			<span>
				Send to {plural(dry.total, "agent")} on {dry.breakdown[0]?.machine}?
			</span>
			{wakeSummary && <WakeSummaryImpl counts={dry.counts} />}
			{spacer && <span className="spacer" />}
			{confirmFirst ? (
				<>
					{confirmBtn}
					{cancelBtn}
				</>
			) : (
				<>
					{cancelBtn}
					{confirmBtn}
				</>
			)}
		</div>
	);
}
