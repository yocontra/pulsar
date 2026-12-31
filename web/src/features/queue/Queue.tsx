import {
	CheckIcon,
	ChevronDownIcon,
	ChevronRightIcon,
	LoaderCircleIcon,
	PencilIcon,
	SendIcon,
	Trash2Icon,
	XIcon,
} from "lucide-react";
import { useEffect, useId, useRef, useState } from "react";
import { receiptLabel } from "../../../../src/receipt-label.ts";
import { api, ProveCancelled } from "../../api/client.ts";
import type {
	QueueActResult,
	QueueItem,
	QueueList,
	QueueState,
} from "../../api/types.ts";
import { useNow } from "../../data/clock.ts";
import { useLive } from "../../data/hooks.ts";
import { keys } from "../../data/keys.ts";
import type { LiveDef } from "../../data/queries.ts";
import { queryClient } from "../../data/runtime.ts";
import { apiErrorText } from "../../lib/api-error.ts";
import { confirmAction } from "../../lib/confirm.ts";
import { ago } from "../../lib/format.ts";
import type { ComposerSlotProps } from "../../lib/registry.tsx";
import { toast } from "../../lib/toast.ts";
import { Outbox } from "./Outbox.tsx";
import { removedToast } from "./undo.ts";
import "./queue.css";

export const STATE_LABEL: Record<QueueState, string> = {
	idle: "Waiting for idle",
	steering: "Waiting for the next model call",
	"next-turn": "Next turn",
	held: "Held",
	retrying: "Retrying",
	offline: "Machine offline",
	sending: "Sending",
};

type Action = "withdraw" | "promote" | "edit";

const queueDef = (agentId: string): LiveDef<QueueList> => ({
	queryKey: keys.queue(agentId),
	queryFn: () => api.queue(agentId),
	poll: 5000,
});

async function run(
	item: QueueItem,
	action: Action,
	body?: string,
): Promise<QueueActResult> {
	const extra = body !== undefined ? { body } : {};
	if (item.mine || action === "edit")
		return api.queueAct(item.agentId, item.messageId, action, extra);
	const op = action === "withdraw" ? "queue.withdraw" : "queue.promote";
	const target = item.where === "outbox" ? {} : { agent: item.agentId };
	return api.actPost(
		op,
		target,
		`/agents/${encodeURIComponent(item.agentId)}/queue/${encodeURIComponent(item.messageId)}/${action}`,
		{ messageId: item.messageId },
		{ body: {} },
	);
}

export function QueueStrip(p: ComposerSlotProps) {
	const id =
		p.target.kind === "agent"
			? p.target.agent.id
			: p.target.kind === "ids" && p.target.ids.length === 1 && !p.viaParent
				? p.target.ids[0]
				: undefined;
	const direct =
		p.target.kind === "ids" && p.target.ids.length === 1 ? p.target.ids[0] : id;
	return (
		<>
			{direct && <Outbox target={direct} />}
			{id && <Strip agentId={id} compact={p.compact} />}
		</>
	);
}

const PROGRESS =
	"inline-flex items-center gap-1 h-[26px] text-muted-foreground text-[length:var(--ds-text-caption,12px)]";

function Strip({ agentId, compact }: { agentId: string; compact: boolean }) {
	const q = useLive(queueDef(agentId));
	const [open, setOpen] = useState(!compact);
	const items = q.data?.items ?? [];
	if (items.length === 0 && !q.data?.partial) return null;
	const first = items[0];
	return (
		<section
			className="q-strip"
			aria-label="Queued messages"
			data-testid="queue-strip"
		>
			<button
				type="button"
				className="q-head"
				aria-expanded={open}
				onClick={() => setOpen((o) => !o)}
			>
				{open ? (
					<ChevronDownIcon aria-hidden="true" />
				) : (
					<ChevronRightIcon aria-hidden="true" />
				)}
				<span className="q-title flex-none font-semibold text-foreground">
					Queued ({items.length})
				</span>
				{!open && first && (
					<span className="min-w-0 truncate text-muted-foreground">
						{STATE_LABEL[first.state]} · {first.body}
					</span>
				)}
			</button>
			{open && (
				<ul className="flex flex-col max-h-[40vh] m-0 p-0 overflow-x-hidden overflow-y-auto list-none border-t border-border">
					{items.map((i) => (
						<Row key={i.messageId} item={i} />
					))}
				</ul>
			)}
			{open && q.data?.partial && (
				<p
					className="m-0 px-2.5 py-1.5 border-t border-border text-muted-foreground [overflow-wrap:anywhere]"
					role="note"
				>
					{q.data.partial}
				</p>
			)}
		</section>
	);
}

function Row({ item }: { item: QueueItem }) {
	const now = useNow();
	const [busy, setBusy] = useState<Action | null>(null);
	const [draft, setDraft] = useState<string | null>(null);
	const area = useRef<HTMLTextAreaElement>(null);
	const whyId = useId();
	useEffect(() => {
		if (draft !== null) area.current?.focus();
	}, [draft !== null]);

	const act = async (action: Action, body?: string) => {
		if (
			action === "withdraw" &&
			!(await confirmAction({
				title: "Remove this queued message?",
				body: `“${item.body.length > 80 ? `${item.body.slice(0, 80)}…` : item.body}” will not be sent.`,
				confirmLabel: "Remove message",
				destructive: true,
			}))
		)
			return;
		setBusy(action);
		try {
			const r = await run(item, action, body);
			if (action === "withdraw") removedToast(item);
			else if (action === "edit") {
				setDraft(null);
				toast("Message updated");
			} else if (
				r.receipt?.state === "queued" &&
				r.receipt.via === "pulsar-native-steer"
			)
				toast("Queued for the next model call");
			else if (
				r.receipt &&
				["queued", "refused", "failed", "unknown", "nacked"].includes(
					r.receipt.state,
				)
			)
				toast(
					receiptLabel(r.receipt) === "unconfirmed"
						? "Delivery unknown"
						: "Couldn't send it now",
					{
						tone: "warning",
						description: r.receipt.detail ?? undefined,
					},
				);
			else if (r.receipt?.via === "codex-queue")
				toast("Added to the Codex queue", {
					description: r.receipt.detail ?? undefined,
				});
			else toast("Sent with urgent priority");
		} catch (e) {
			if (!(e instanceof ProveCancelled))
				toast(
					apiErrorText(
						e,
						action === "withdraw"
							? "remove the message"
							: action === "edit"
								? "save the message"
								: "send the message now",
					),
					{ tone: "error" },
				);
		} finally {
			// Keep the progress until the list shows the new state, or the button
			// comes back for a moment and takes a second click.
			await queryClient
				.invalidateQueries({ queryKey: keys.queue(item.agentId) })
				.catch(() => {});
			setBusy(null);
		}
	};

	const sendingNow = item.state === "steering" && !item.canPromote;

	// Why a control is off, as text the server wrote: a phone has no hover.
	// One line for each different reason; each button points at its own.
	const reasons = [
		!item.canPromote && !sendingNow && item.why.promote,
		item.mine && !item.canEdit && item.why.edit,
		!item.canWithdraw && item.why.withdraw,
	].filter((w, i, all): w is string => !!w && all.indexOf(w) === i);

	const button = (
		action: Action,
		label: string,
		enabled: boolean,
		why: string | undefined,
		onClick: () => void,
	) =>
		busy === action || (action === "promote" && sendingNow) ? (
			<span className={PROGRESS} role="status">
				<LoaderCircleIcon
					className="ds-spin-anim size-3.5"
					aria-hidden="true"
				/>
				{action === "withdraw"
					? "Removing"
					: action === "promote"
						? "Sending now"
						: "Saving"}
			</span>
		) : (
			<button
				type="button"
				className={`ds-btn is-sm${action === "withdraw" ? " is-danger" : action === "promote" ? " is-primary" : ""}`}
				disabled={!enabled || busy !== null}
				aria-label={`${label}: ${item.body.slice(0, 40)}`}
				aria-describedby={
					!enabled && why ? `${whyId}-${reasons.indexOf(why)}` : undefined
				}
				onClick={onClick}
			>
				{action === "promote" ? (
					<SendIcon aria-hidden="true" />
				) : action === "edit" ? (
					<PencilIcon aria-hidden="true" />
				) : (
					<Trash2Icon aria-hidden="true" />
				)}
				<span>{label}</span>
			</button>
		);

	return (
		<li className="q-row" data-state={item.state}>
			<div className="flex flex-wrap items-center gap-1.5 col-start-1 min-w-0">
				<span className="min-w-0 font-medium text-foreground [overflow-wrap:anywhere]">
					{item.from.name}
				</span>
				<span className={`q-chip is-${item.state}`}>
					{STATE_LABEL[item.state]}
					{item.state === "retrying" && item.attempt > 1
						? ` (try ${item.attempt})`
						: ""}
				</span>
				{item.priority !== "normal" && (
					<span className="q-prio">
						{item.priority === "urgent" ? "Urgent" : "Don't wake"}
					</span>
				)}
				<span
					className="text-muted-foreground text-[length:var(--ds-text-caption,12px)]"
					title={new Date(item.createdAt).toLocaleString(undefined, {
						dateStyle: "medium",
						timeStyle: "short",
					})}
				>
					{ago(item.createdAt, now)}
				</span>
			</div>
			{item.detail && <p className="q-detail">{item.detail}</p>}
			{draft === null ? (
				<details className="q-body">
					<summary title="Read full message">
						<span>{item.body}</span>
					</summary>
				</details>
			) : (
				<div className="q-edit">
					<textarea
						ref={area}
						className="w-full px-2 py-1.5 border border-[var(--ds-control-border,var(--ds-border))] rounded-[var(--ds-radius-sm,6px)] bg-card text-foreground [font:inherit] resize-y focus-visible:outline-2 focus-visible:outline-ring focus-visible:outline-offset-1"
						aria-label="Edit message"
						value={draft}
						rows={3}
						onChange={(e) => setDraft(e.target.value)}
						onKeyDown={(e) => {
							if (e.key === "Escape") setDraft(null);
							if (e.key === "Enter" && (e.metaKey || e.ctrlKey)) {
								e.preventDefault();
								if (draft.trim() && !busy) void act("edit", draft);
							}
						}}
					/>
					<div className="q-actions">
						{busy === "edit" ? (
							<span className={PROGRESS} role="status">
								<LoaderCircleIcon
									className="ds-spin-anim size-3.5"
									aria-hidden="true"
								/>
								Saving
							</span>
						) : (
							<>
								<button
									type="button"
									className="ds-btn is-sm"
									onClick={() => setDraft(null)}
								>
									<XIcon aria-hidden="true" />
									<span>Cancel</span>
								</button>
								<button
									type="button"
									className="ds-btn is-sm is-primary"
									disabled={!draft.trim() || draft.trim() === item.body}
									onClick={() => void act("edit", draft)}
								>
									<CheckIcon aria-hidden="true" />
									<span>Save</span>
								</button>
							</>
						)}
					</div>
				</div>
			)}
			{draft === null && (
				<div className="q-actions">
					{button(
						"promote",
						"Send now",
						item.canPromote,
						item.why.promote,
						() => void act("promote"),
					)}
					{item.mine &&
						button("edit", "Edit", item.canEdit, item.why.edit, () =>
							setDraft(item.body),
						)}
					{button(
						"withdraw",
						"Remove",
						item.canWithdraw,
						item.why.withdraw,
						() => void act("withdraw"),
					)}
				</div>
			)}
			{draft === null &&
				reasons.map((why, i) => (
					<p className="q-why" id={`${whyId}-${i}`} key={why}>
						{why}
					</p>
				))}
		</li>
	);
}
