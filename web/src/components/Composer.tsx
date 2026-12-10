import { ArrowUpIcon, PlusIcon } from "lucide-react";
import { type ReactNode, useEffect, useMemo, useRef, useState } from "react";
import { receiptLabel } from "../../../src/receipt-label.ts";
import { ApiError, api, ProveCancelled } from "../api/client.ts";
import type {
	AgentRow,
	Priority,
	ReceiptRow,
	ReceiptState,
	SendRequest,
	SendResult,
	Wake,
} from "../api/types.ts";
import { useReceipts } from "../data/hooks.ts";
import { localId, newClientId, sendMessage } from "../data/mutations.ts";
import { localSend } from "../data/pending.ts";
import {
	ComposerDraft,
	directDraftKey,
	openComposers,
	showsStop,
} from "../lib/composer-draft.ts";
import {
	ComposerActionsProvider,
	useComposerActions,
} from "../lib/composer-menu.tsx";
import { takePendingDeepLink } from "../lib/deeplink.ts";
import { num, plural, RECEIPT_WORDS, sentence } from "../lib/format.ts";
import { useInFlight } from "../lib/inflight.ts";
import { lazy } from "../lib/lazy.tsx";
import { type ComposerSlotProps, Slot } from "../lib/registry.tsx";
import { navigate } from "../lib/router.ts";
import { observer } from "../lib/signals.ts";
import { commandLine, composerCommandAgent } from "../lib/slash.ts";
import { attention } from "../lib/store.ts";
import { proveAsk } from "../prove/state.ts";
import {
	PromptInput,
	PromptInputBody,
	PromptInputFooter,
	PromptInputSubmit,
	PromptInputTextarea,
	PromptInputTools,
} from "./ai-elements/prompt-input.tsx";
import { Layer } from "./desktop/Layer.tsx";
import { Kbd, withKeys } from "./ui/kbd.tsx";

export type Target =
	| { kind: "agent"; agent: AgentRow }
	| { kind: "selector"; selector: string; label: string }
	| {
			kind: "ids";
			ids: string[];
			label: string;
			workspaceAgent?: string;
			/** Parent-scoped uploads, reserved for the exact child in ids[0]. */
			forwardAttachmentParent?: string;
			commandAgent?: Pick<
				AgentRow,
				"id" | "name" | "harness" | "model" | "status"
			> & { controlsRevision?: string };
	  };

/**
 * Who a composer writes to: a change drops the dry run and errors. Callers
 * also key each composer by its agent or node, so a draft or a late send
 * result never carries over to the next one.
 */
function targetKey(t: Target): string {
	if (t.kind === "agent") return `agent:${t.agent.id}`;
	if (t.kind === "ids") return `ids:${t.ids.join(",")}`;
	return `selector:${t.selector}`;
}

export function targetRequest(t: Target): Pick<SendRequest, "to" | "ids"> {
	if (t.kind === "agent") return { ids: [t.agent.id] };
	if (t.kind === "ids") return { ids: t.ids };
	return { to: t.selector };
}

export const PRIORITY_HINT: Record<Priority, string> = {
	urgent:
		"Requests mid-turn delivery where supported. Other sessions queue the message.",
	normal:
		"Queues for the next turn. Wakes an idle session if it supports push.",
	fyi: "Waits in the inbox without waking the session.",
};

const PRIORITIES: { value: Priority; label: string; hint: string }[] = [
	{ value: "urgent", label: "Send now", hint: PRIORITY_HINT.urgent },
	{
		value: "normal",
		label: "Next turn",
		hint: PRIORITY_HINT.normal,
	},
	{ value: "fyi", label: "Don't wake", hint: PRIORITY_HINT.fyi },
];

function choicesFor(steer?: boolean) {
	return steer === false
		? PRIORITIES.map((p) =>
				p.value === "urgent"
					? {
							...p,
							label: "Urgent",
							hint: "This session controls when it reads urgent messages.",
						}
					: p,
			)
		: PRIORITIES;
}

function PriorityPickerImpl({
	choices = PRIORITIES,
	value,
	onChange,
}: {
	choices?: typeof PRIORITIES;
	value: Priority;
	onChange: (p: Priority) => void;
}) {
	return (
		<div className="seg d-seg" role="radiogroup" aria-label="Priority">
			{choices.map((p) => (
				<button
					type="button"
					key={p.value}
					role="radio"
					aria-checked={value === p.value}
					className={value === p.value ? "on" : ""}
					title={p.hint}
					onClick={() => onChange(p.value)}
				>
					{p.label}
				</button>
			))}
		</div>
	);
}

/**
 * Send that was already confirmed by the operator (retry failed, message
 * non-repliers): when the daemon answers 409 `confirm`, resend with its token.
 * A new send, so it drops the first send's client id (the daemon answers a
 * repeated id with the first result and delivers nothing).
 */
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

/** Why the daemon asked to confirm again (a 409 from /send). */
export function reconfirmText(r: SendResult) {
	if (r.reconfirm === "stale_token")
		return `The confirmation expired. Check the recipients again: ${plural(r.total, "agent")}.`;
	if (r.reconfirm === "confirm")
		return `The daemon wants a confirmation for ${plural(r.total, "agent")}.`;
	return `The recipients changed by more than 5% since you checked: now ${plural(r.total, "agent")}.`;
}

export type Tier = "direct" | "inline" | "dialog";
/**
 * Confirmation tiers: one recipient sends at once, a few on one machine
 * confirm inline, anything wider (everyone, 250+) in the dialog with the
 * breakdown. One click: no type-the-count friction.
 */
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

/**
 * The confirmation a dry run (or a 409 from /send) shows. A reconfirm
 * always asks, even for one recipient: the text is out of the box, and
 * without a confirmation it would be lost unsent.
 */
export function confirmTier(
	dry: SendResult,
	drift: boolean,
	everyone: boolean,
): Tier {
	const tier = tierFor(dry.total, dry.machines, everyone);
	return drift && tier === "direct" ? "inline" : tier;
}

interface ComposerProps {
	target: Target;
	defaultPriority?: Priority;
	placeholder?: string;
	describedBy?: string;
	/** Header line ("To: apparish-auth @ studio"). */
	showTo?: boolean;
	onSent?: (r: SendResult, req: SendRequest) => void;
	autofocus?: boolean;
	/** Keep the receipts of the last send under the composer. */
	inlineReceipts?: boolean;
	/** Phone: one row (priority menu, text field, round send button). */
	compact?: boolean;
	/** In a sheet: a send in flight keeps the sheet from closing. */
	inSheet?: boolean;
	/**
	 * A subagent that can't take messages: the send goes to its parent,
	 * naming it (`SendRequest.viaParent`).
	 */
	viaParent?: boolean;
	/** Steering support of a running recipient addressed through a child page. */
	busySteer?: boolean;
	/**
	 * The conversation shows our sent bubble (a live transcript): the bubble
	 * carries Delivered / Read / Replied, and the composer only failures.
	 */
	bubbleReceipts?: boolean;
	/** Optional controls rendered at the top edge inside the composer dock. */
	header?: ReactNode;
}

function ComposerImpl({
	target,
	defaultPriority = "normal",
	placeholder,
	describedBy,
	showTo = true,
	onSent,
	autofocus,
	inlineReceipts = true,
	compact = false,
	inSheet = false,
	viaParent = false,
	busySteer,
	bubbleReceipts = false,
	header,
}: ComposerProps) {
	const [hasText, setHasText] = useState(false);
	const [priority, setPriority] = useState<Priority>(defaultPriority);
	const [expectReply, setExpectReply] = useState(false);
	const [actions, actionsApi] = useComposerActions();
	const [phase, setPhase] = useState<
		"idle" | "checking" | "confirm" | "sending"
	>("idle");
	// Prove Human, when the send asks for it, sits on top with its own X.
	useInFlight(inSheet && phase === "sending" && !proveAsk.value);
	const [dry, setDry] = useState<SendResult | null>(null);
	const [drift, setDrift] = useState(false);
	const [error, setError] = useState<string | null>(null);
	/** The command that just ran in the agent's session (a note under the box). */
	const [ran, setRan] = useState<{ command: string; detail?: string } | null>(
		null,
	);
	const [deepLinkNotice, setDeepLinkNotice] = useState(false);
	/** The send that failed (same client id), for Retry. */
	const [failed, setFailed] = useState<SendRequest | null>(null);
	const [last, setLast] = useState<{
		id: string;
		req: SendRequest;
		total: number;
	} | null>(null);
	const ta = useRef<HTMLTextAreaElement>(null);
	const pending = useRef<{
		body: string;
		revision: string;
		imageRefs?: string[];
		forwardRefs?: string[];
	}>({ body: "", revision: "" });
	const legacyKey = targetKey(target);
	const key =
		target.kind === "selector"
			? legacyKey
			: directDraftKey(targetRequest(target).ids, viaParent);
	const draft = useMemo(
		() => ComposerDraft.open(key, target.kind === "ids" ? null : legacyKey),
		[key, legacyKey, target.kind],
	);
	const targetAgentId = target.kind === "agent" ? target.agent.id : null;
	const targetSelector = target.kind === "selector" ? target.selector : null;
	const prevResetKey = useRef(key);
	const active = useRef<ComposerDraft | null>(null);
	useEffect(() => {
		if (prevResetKey.current !== key) {
			prevResetKey.current = key;
			setDeepLinkNotice(false);
		}
		setPhase("idle");
		setDry(null);
		setLast(null);
		setError(null);
		setFailed(null);
		setRan(null);
		setPriority(defaultPriority);
	}, [key]);
	useEffect(() => {
		const field = ta.current;
		if (!field) return;
		const sync = () => {
			draft.text = field.value;
			setHasText(!!field.value.trim());
			draft.checkpoint();
		};
		const open = {
			draft,
			field: () => field,
			text: () => field.value,
			persistent: target.kind !== "selector",
			accept: (revision: string) => {
				if (draft.checkpoint().revision !== revision) return;
				field.value = "";
				draft.text = "";
				draft.clear();
				field.dispatchEvent(new Event("input", { bubbles: true }));
			},
		};
		active.current = draft;
		openComposers.set(key, open);
		field.value = draft.text;
		field.addEventListener("input", sync);
		const applyPendingDeepLink = () => {
			const staged = takePendingDeepLink({
				keys: [key, legacyKey],
				agentId: targetAgentId,
				selector: targetSelector,
			});
			if (!staged) return;
			field.value = staged;
			draft.text = staged;
			draft.checkpoint();
			setDeepLinkNotice(true);
			field.focus();
		};
		applyPendingDeepLink();
		field.dispatchEvent(new Event("input", { bubbles: true }));
		addEventListener("pulsar:deeplink", applyPendingDeepLink);
		const unwatch = draft.watch(() => draft.checkpoint());
		return () => {
			removeEventListener("pulsar:deeplink", applyPendingDeepLink);
			field.removeEventListener("input", sync);
			unwatch();
			if (active.current === draft) active.current = null;
			if (openComposers.get(key) === open) openComposers.delete(key);
		};
	}, [draft, key, legacyKey, target.kind, targetAgentId, targetSelector]);

	const accept = (revision: string) => {
		setDeepLinkNotice(false);
		openComposers.get(key)?.accept(revision);
		draft.accept(revision);
	};

	useEffect(() => {
		if (autofocus) ta.current?.focus();
	}, [key, autofocus]);

	const everyone = target.kind === "selector" && target.selector.trim() === "*";
	const base = (): SendRequest => ({
		...targetRequest(target),
		body: pending.current.body,
		...(pending.current.imageRefs?.length
			? { imageRefs: pending.current.imageRefs }
			: {}),
		...(pending.current.forwardRefs?.length
			? { forwardRefs: pending.current.forwardRefs }
			: {}),
		priority,
		expectReply,
		...(viaParent ? { viaParent: true } : {}),
	});

	/**
	 * Sends (or retries `again` with its client id). In the open session the
	 * message shows at once as a sending bubble (data/mutations.ts) and a
	 * failure stays on that bubble with
	 * Retry. Anything else (several recipients, a subagent's parent) shows
	 * "Sending…" here, and a failure an error with Retry.
	 */
	const doSend = async (token?: string, again?: SendRequest) => {
		const attempt = pending.current;
		const { revision } = attempt;
		if (!again && draft.checkpoint().revision !== revision) {
			setPhase("idle");
			setDry(null);
			setError("The draft changed. Check the recipients again.");
			return;
		}
		setPhase("sending");
		setError(null);
		setFailed(null);
		const request = again ?? { ...base(), resolveToken: token };
		const req = {
			...request,
			clientId: request.clientId ?? newClientId(),
		};
		const p = sendMessage({
			req,
			settledDraft: () => accept(revision),
			...(target.kind === "agent" ? { agentId: target.agent.id } : {}),
		});
		const shown = localSend(localId(req.clientId!)) !== null;
		if (shown && active.current === draft) {
			const field = ta.current;
			if (field && draft.checkpoint().revision === revision) {
				field.value = "";
				draft.detach();
				draft.clear();
				field.dispatchEvent(new Event("input", { bubbles: true }));
			}
			setPhase("idle");
		}

		const restore = () => {
			const open = openComposers.get(key);
			const current = open?.draft ?? draft;
			const field = open?.field();
			if (current.restoreDetached(revision) && field && !field.value) {
				field.value = current.text;
				field.dispatchEvent(new Event("input", { bubbles: true }));
			}
		};
		try {
			const r = await p;
			if (shown && (r.drift || r.reconfirm)) restore();
			if (active.current !== draft || pending.current !== attempt) return;
			if (r.drift || r.reconfirm) {
				setDry(r);
				setDrift(true);
				setPhase("confirm");
				return;
			}
			setPhase("idle");
			setDry(null);
			setDrift(false);
			setLast({ id: r.messageId!, req, total: r.total });
			onSent?.(r, req);
		} catch (err) {
			if (err instanceof ProveCancelled && shown) {
				restore();
				return;
			}
			if (active.current !== draft || pending.current !== attempt) return;
			setPhase("idle");
			if (err instanceof ProveCancelled || shown) return;
			setError(err instanceof ApiError ? err.message : "Send failed");
			setFailed(req);
		}
	};

	/**
	 * A `/name args` line to one agent runs in its session (typed into its
	 * terminal or through its harness's API): an acting op, so Prove Human
	 * first. The daemon chooses the delivery method for the command.
	 */
	const commandAgent = composerCommandAgent(target, viaParent);
	const runSlash = async (line: string, fromDraft: boolean) => {
		if (!commandAgent || phase !== "idle") return;
		setError(null);
		setFailed(null);
		setRan(null);
		const { revision } = draft.checkpoint();
		setPhase("sending");
		try {
			const r = await api.runCommand(commandAgent.id, line);
			if (r.result === "ok" && fromDraft) accept(revision);
			if (active.current !== draft) return;
			setPhase("idle");
			if (r.result === "ok") {
				setRan({ command: line.split(" ")[0]!, detail: r.detail });
				return;
			}
			setError(`${line.split(" ")[0]} didn't run: ${r.detail ?? r.result}`);
		} catch (err) {
			if (active.current !== draft) return;
			setPhase("idle");
			if (err instanceof ProveCancelled) return;
			setError(err instanceof ApiError ? err.message : "Couldn't run it");
		}
	};

	const queueTarget =
		target.kind === "agent"
			? target.agent.id
			: target.kind === "ids" && target.ids.length === 1 && !viaParent
				? target.ids[0]
				: undefined;
	const prompt =
		queueTarget &&
		attention.value.find(
			(item) =>
				item.agent.id === queueTarget ||
				item.agent.address === queueTarget ||
				item.approval?.agentId === queueTarget,
		);
	const reason =
		target.kind === "agent" ? target.agent.needsYou?.reason : undefined;
	const queueMessage = prompt
		? prompt.kind === "terminal" ||
			(prompt.kind === "approval" &&
				(!prompt.approval ||
					(prompt.approval.state === "pending" &&
						(prompt.approval.kind ?? "permission") === "permission")))
		: reason === "approval" || reason === "terminal";
	const sendLabel = queueMessage ? "Queue message" : "Send";

	const start = async (text: string) => {
		if (!text.trim() && !draft.ready().length) return;
		if (draft.blocked() || phase !== "idle" || !ta.current) return;
		const line =
			commandAgent && !draft.asText.value && !draft.files.value.length
				? commandLine(text)
				: null;
		if (line && commandAgent) return runSlash(line, true);
		setRan(null);
		// The files went to the agent's machine already: the message names them.
		const files = draft.ready();
		if (
			viaParent &&
			files.length &&
			(target.kind !== "ids" ||
				!target.forwardAttachmentParent ||
				files.some((file) => !file.forwardRef))
		) {
			setError(
				"Remove the attachments or wait for forwarding to become available.",
			);
			return;
		}
		pending.current = {
			body: viaParent ? text.trim() : draft.body(text),
			...(viaParent
				? {
						forwardRefs: files.flatMap((f) =>
							f.forwardRef ? [f.forwardRef] : [],
						),
					}
				: {
						imageRefs: files.flatMap((f) => (f.imageRef ? [f.imageRef] : [])),
					}),
			revision: draft.checkpoint().revision,
		};
		// One recipient (an agent, a subagent): no confirmation to show.
		if (
			target.kind === "agent" ||
			(target.kind === "ids" && target.ids.length === 1)
		)
			return doSend();
		setPhase("checking");
		try {
			const r = await api.send({ ...base(), dryRun: true });
			if (active.current !== draft) return;
			setDry(r);
			setDrift(false);
			const tier = tierFor(r.total, r.machines, everyone);
			if (r.total === 0) {
				setError("No agents match.");
				setPhase("idle");
			} else if (tier === "direct") await doSend(r.resolveToken);
			else setPhase("confirm");
		} catch (err) {
			if (active.current !== draft) return;
			setError(
				err instanceof ApiError ? err.message : "Couldn't check the recipients",
			);
			setPhase("idle");
		}
	};

	const cancel = () => {
		setPhase("idle");
		setDry(null);
	};

	const tier = dry ? confirmTier(dry, drift, everyone) : null;
	const pendingSubmit = phase === "checking" || phase === "sending";

	// What the toolbar slots (lib/registry.tsx) get.
	const slot: ComposerSlotProps = {
		viaParent,
		runCommand: (line) => void runSlash(line, false),
		target,
		compact,
		busy: phase === "checking" || phase === "sending",
		hasText,
		textarea: ta,
		draft,
	};
	const blocked = draft.blocked();
	const canSend =
		(hasText || draft.ready().length > 0) && !blocked && phase === "idle";
	// The agent works and the draft is empty: Stop (composer.right) replaces Send.
	const stopMode = showsStop(
		target.kind === "agent" ? target.agent : null,
		hasText,
		draft,
	);
	const busyRecipient =
		target.kind === "agent" && target.agent.status === "busy"
			? target.agent
			: null;
	const steer = busySteer ?? busyRecipient?.capabilities?.steer;
	const choices = choicesFor(steer);
	const showTiming =
		busySteer === true ||
		(!!busyRecipient &&
			(busyRecipient.capabilities?.steer ?? busyRecipient.reach === "push"));
	const form = compact ? (
		<ComposerActionsProvider value={actionsApi}>
			<Slot name="composer.top" {...slot} />
			<PromptInput
				keepTextOnSubmit
				onSubmit={start}
				className="prompt m-prompt"
			>
				<ComposerPlus
					actions={actions}
					priorities={choices}
					hidePriorities={showTiming}
					priority={priority}
					onPriority={setPriority}
					expectReply={expectReply}
					onExpectReply={setExpectReply}
				/>
				{/* Attach and commands: their entries go in the + menu; what
				    outlives it (file inputs, the sheet) stays mounted here. */}
				<Slot name="composer.left" {...slot} />
				<PromptInputBody>
					<PromptInputTextarea
						ref={ta}
						className="composer-input"
						placeholder={placeholder ?? "Message"}
						aria-label="Message"
						aria-describedby={describedBy}
						enterKeyHint="send"
					/>
				</PromptInputBody>
				<Slot name="composer.right" {...slot} />
				{!stopMode && (
					<PromptInputSubmit
						className="send-btn m-send"
						pending={pendingSubmit}
						aria-label={sendLabel}
						title={blocked ?? sendLabel}
						disabled={!canSend}
					>
						{!pendingSubmit ? (
							<ArrowUpIcon className="size-[18px]" strokeWidth={2.6} />
						) : undefined}
					</PromptInputSubmit>
				)}
				<Slot name="composer.end" {...slot} />
			</PromptInput>
		</ComposerActionsProvider>
	) : null;

	const clearDeepLinkDraft = () => {
		setDeepLinkNotice(false);
		const field = ta.current;
		if (field) {
			field.value = "";
			field.dispatchEvent(new Event("input", { bubbles: true }));
		}
		draft.text = "";
		draft.clear();
	};

	const deepLinkBanner = deepLinkNotice ? (
		<div className="composer-deeplink" role="status" data-deeplink-banner>
			<span>Prefilled from link — review before sending</span>
			<span className="composer-deeplink-actions">
				<button
					type="button"
					className="composer-deeplink-btn"
					onClick={clearDeepLinkDraft}
				>
					Clear
				</button>
				<button
					type="button"
					className="composer-deeplink-btn"
					onClick={() => setDeepLinkNotice(false)}
				>
					Dismiss
				</button>
			</span>
		</div>
	) : null;

	return (
		<div className={`composer${compact ? " m-composer" : ""}`}>
			{header}
			{deepLinkBanner}
			{compact && showTiming && (
				<PriorityPicker
					value={priority}
					onChange={setPriority}
					choices={choices}
				/>
			)}
			{form}
			{!compact && showTo && (
				<div className="composer-to">
					<span className="muted">To</span>{" "}
					<span className="composer-to-who">
						{target.kind === "agent"
							? `${target.agent.name} on ${target.agent.machine}`
							: target.label}
					</span>
				</div>
			)}
			{!compact && (
				<PromptInput keepTextOnSubmit onSubmit={start} className="prompt">
					<Slot name="composer.top" {...slot} />
					<PromptInputBody>
						<PromptInputTextarea
							ref={ta}
							className="composer-input"
							placeholder={placeholder ?? "Message…"}
							aria-label="Message"
							aria-describedby={describedBy}
						/>
					</PromptInputBody>
					<PromptInputFooter className="composer-bar">
						<PromptInputTools className="composer-tools">
							<Slot name="composer.left" {...slot} />
							<PriorityPicker
								value={priority}
								onChange={setPriority}
								choices={choices}
							/>
							<label className="check d-toggle">
								<input
									type="checkbox"
									className="d-check"
									checked={expectReply}
									onChange={(e) => setExpectReply(e.currentTarget.checked)}
								/>
								Expect a reply
							</label>
						</PromptInputTools>
						<span className="composer-hint hide-mobile">
							<Kbd keys={["mod", "enter"]} /> {sendLabel}
						</span>
						<Slot name="composer.right" {...slot} />
						{!stopMode && (
							<PromptInputSubmit
								className="send-btn"
								pending={pendingSubmit}
								aria-label={sendLabel}
								title={blocked ?? withKeys(sendLabel, ["mod", "enter"])}
								disabled={!canSend}
							>
								{!pendingSubmit ? (
									<ArrowUpIcon className="size-4" strokeWidth={2.6} />
								) : undefined}
							</PromptInputSubmit>
						)}
					</PromptInputFooter>
				</PromptInput>
			)}
			{phase !== "idle" && phase !== "confirm" && (
				<p className="muted small" role="status">
					{phase === "checking" ? "Checking recipients…" : "Sending…"}
				</p>
			)}
			{ran && !error && (
				<p className="composer-ran" role="status">
					{ran.detail || (
						<>
							Ran <code>{ran.command}</code> in{" "}
							{target.kind === "agent" ? target.agent.name : "the agent"}
							{"'"}s session
						</>
					)}
				</p>
			)}
			{error && (
				<p className="error" role="alert">
					{error}
					{failed && (
						<>
							{" "}
							<button
								type="button"
								className="link"
								onClick={() => void doSend(undefined, failed)}
							>
								Retry
							</button>
						</>
					)}
				</p>
			)}
			{phase === "confirm" && dry && tier === "inline" && (
				<div
					className="confirm-inline"
					role="alertdialog"
					aria-label="Confirm send"
				>
					{drift && <p className="warn">{reconfirmText(dry)}</p>}
					<span>
						Send to {plural(dry.total, "agent")} on {dry.breakdown[0]?.machine}?
					</span>
					<WakeSummary counts={dry.counts} />
					<button
						type="button"
						className="btn primary"
						onClick={() => doSend(dry.resolveToken)}
					>
						Confirm send to {num(dry.total)}
					</button>
					<button type="button" className="btn" onClick={cancel}>
						Cancel
					</button>
				</div>
			)}
			{phase === "confirm" && dry && tier === "dialog" && (
				<ConfirmDialog
					result={dry}
					drift={drift}
					everyone={everyone}
					onCancel={cancel}
					onConfirm={() => doSend(dry.resolveToken)}
				/>
			)}
			{inlineReceipts && last && (
				<Receipts
					messageId={last.id}
					total={last.total}
					expectReply={last.req.expectReply ?? false}
					// One agent: its bubble shows Delivered / Read / Replied
					// (session/DeliveryNote.tsx); here only a failure, with Retry.
					// (No live transcript means no bubble: the line stays.)
					failuresOnly={bubbleReceipts}
					onResend={(ids) =>
						sendConfirmed({
							...last.req,
							to: undefined,
							ids,
							resolveToken: undefined,
						}).then(
							(r) =>
								r.messageId &&
								setLast({
									id: r.messageId,
									req: { ...last.req, ids },
									total: r.total,
								}),
						)
					}
				/>
			)}
		</div>
	);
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
					<WakeSummary counts={result.counts} />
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
				<button type="button" className="d-btn" onClick={onCancel}>
					Cancel
				</button>
				<button type="button" className="d-btn primary" onClick={onConfirm}>
					Send to {num(result.total)}
				</button>
			</div>
		</Layer>
	);
}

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

/** Receipts in plain words, live from the stream. */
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
	/** Show nothing unless the send failed (the bubble carries the rest). */
	failuresOnly?: boolean;
}) {
	const { data: r } = useReceipts(messageId);
	const counts = r?.totals ?? { queued: total };
	const n = r?.total ?? total;
	const items = r?.items ?? [];
	const failed = items.filter((i) => i.state === "failed");
	const nonRepliers = items.filter((i) => i.state !== "replied");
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
				<ReceiptWords row={one} />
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
				{failed.length > 0 && onResend && (
					<button
						type="button"
						className="btn small d-btn sm"
						onClick={() => onResend(failed.map((f) => f.agentId))}
					>
						Retry {num(failed.length)} failed
					</button>
				)}
				{expectReply && nonRepliers.length > 0 && r && (
					<button
						type="button"
						className="btn small d-btn sm"
						onClick={() =>
							navigate({ view: "ids", ids: nonRepliers.map((x) => x.agentId) })
						}
					>
						Message {num(nonRepliers.length)} non-repliers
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
							<ReceiptWords row={x} />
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

export const PriorityPicker = PriorityPickerImpl;
/** The phone's + button and menu (a phone-only chunk: Konsta's Menu). */
const ComposerPlus = lazy(
	() => import("../mobile/ComposerPlus.tsx"),
	() => (
		<div className="m-prio">
			<button
				type="button"
				className="m-prio-btn m-plus"
				aria-label="Message options"
				disabled
			>
				<PlusIcon className="size-5" strokeWidth={2.4} />
			</button>
		</div>
	),
);
export const Composer = observer(ComposerImpl);
export const WakeSummary = WakeSummaryImpl;
export const ConfirmDialog = ConfirmDialogImpl;
export const Receipts = ReceiptsImpl;
const ReceiptWords = ReceiptWordsImpl;
