import { ArrowUpIcon, PlusIcon } from "lucide-react";
import { type ReactNode, useEffect, useMemo, useRef, useState } from "react";
import { api, ProveCancelled } from "../api/client.ts";
import { proveAsk } from "../api/prove-state.ts";
import type { Priority, SendRequest, SendResult } from "../api/types.ts";
import { observer } from "../base/signals.ts";
import { localId, newClientId, sendMessage } from "../data/mutations.ts";
import { sendDirect } from "../data/outbox.ts";
import { localSend } from "../data/pending.ts";
import { Kbd, withKeys } from "../ds/ui/kbd.tsx";
import { apiErrorText } from "../lib/api-error.ts";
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
import { subscribeDeepLink } from "../lib/deeplink.ts";
import { useInFlight } from "../lib/inflight.ts";
import { lazy } from "../lib/lazy.tsx";
import { type ComposerSlotProps, Slot } from "../lib/registry.tsx";
import { commandLine, composerCommandAgent } from "../lib/slash.ts";
import { attention } from "../lib/store.ts";
import type { Target } from "../lib/target.ts";
import {
	PromptInput,
	PromptInputBody,
	PromptInputFooter,
	PromptInputSubmit,
	PromptInputTextarea,
	PromptInputTools,
} from "./ai-elements/prompt-input.tsx";
import {
	ConfirmDialog,
	confirmTier,
	DeepLinkBanner,
	type LinkedPrompt,
	preflightSend,
	reconfirmText,
	resendFollowUp,
	SendConfirm,
	sendConfirmed,
	tierFor,
	WakeSummary,
} from "./composer/ConfirmDialog.tsx";
import {
	choicesFor,
	PRIORITY_HINT,
	PriorityChip,
	PriorityPicker,
} from "./composer/PriorityPicker.tsx";
import { Receipts } from "./composer/Receipts.tsx";
import {
	SEND_IDLE,
	type SendEvent,
	type SendNote,
	sendTransition,
} from "./composer/send-state.ts";

export type { Target };

const targetKey = (t: Target) =>
	t.kind === "agent"
		? `agent:${t.agent.id}`
		: t.kind === "ids"
			? `ids:${t.ids.join(",")}`
			: `selector:${t.selector}`;
export const targetRequest = (t: Target): Pick<SendRequest, "to" | "ids"> =>
	t.kind === "agent"
		? { ids: [t.agent.id] }
		: t.kind === "ids"
			? { ids: t.ids }
			: { to: t.selector };

interface ComposerProps {
	target: Target;
	defaultPriority?: Priority;
	placeholder?: string;
	describedBy?: string;
	showTo?: boolean;
	onSent?: (r: SendResult, req: SendRequest) => void;
	autofocus?: boolean;
	inlineReceipts?: boolean;
	compact?: boolean;
	inSheet?: boolean;
	viaParent?: boolean;
	busySteer?: boolean;
	bubbleReceipts?: boolean;
	header?: ReactNode;
}

function clearField(field: HTMLTextAreaElement | null) {
	if (!field) return;
	field.value = "";
	field.dispatchEvent(new Event("input", { bubbles: true }));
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
	const [flow, setFlow] = useState(SEND_IDLE);
	const flowNow = useRef(flow);
	const step = (event: SendEvent) => {
		const next = sendTransition(flowNow.current, event);
		if (!next) return false;
		flowNow.current = next;
		setFlow(next);
		return true;
	};
	const note = flow.kind === "idle" ? flow.note : null;
	useInFlight(inSheet && flow.kind === "sending" && !proveAsk.value);
	const [deepLinkNotice, setDeepLinkNotice] = useState<LinkedPrompt | null>(
		null,
	);
	const [last, setLast] = useState<{
		id: string;
		req: SendRequest;
		total: number;
	} | null>(null);
	const ta = useRef<HTMLTextAreaElement>(null);
	const intercept: ComposerSlotProps["intercept"] = useRef(null);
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
			setDeepLinkNotice(null);
		}
		step({ type: "reset" });
		setLast(null);
		setPriority(defaultPriority);
	}, [key]);

	useEffect(() => {
		const field = ta.current;
		if (!field) return;
		const sync = () => {
			setDeepLinkNotice((n) =>
				n && !n.pending && field.value !== n.text ? null : n,
			);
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
				draft.text = "";
				draft.clear();
				clearField(field);
			},
		};
		active.current = draft;
		openComposers.set(key, open);
		field.value = draft.text;
		field.addEventListener("input", sync);
		const stopDeepLink = subscribeDeepLink(
			{
				keys: [key, legacyKey],
				agentId: targetAgentId,
				selector: targetSelector,
			},
			(staged) => {
				const pending = !!field.value || draft.files.peek().length > 0;
				if (!pending) {
					field.value = staged;
					field.dispatchEvent(new Event("input", { bubbles: true }));
					field.focus({ preventScroll: true });
				}
				setDeepLinkNotice({ text: staged, pending });
			},
		);
		field.dispatchEvent(new Event("input", { bubbles: true }));
		const unwatch = draft.watch(() => draft.checkpoint());
		return () => {
			stopDeepLink();
			field.removeEventListener("input", sync);
			unwatch();
			if (active.current === draft) active.current = null;
			if (openComposers.get(key) === open) openComposers.delete(key);
		};
	}, [draft, key, legacyKey, target.kind, targetAgentId, targetSelector]);

	const accept = (revision: string) => {
		setDeepLinkNotice(null);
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

	const doSend = async (token?: string, again?: SendRequest) => {
		const { revision } = pending.current;
		if (!again && draft.checkpoint().revision !== revision) {
			step({
				type: "end",
				op: flowNow.current.op,
				note: {
					kind: "error",
					text: "Check recipients again after editing the draft.",
				},
			});
			return;
		}
		if (!step({ type: "send" })) return;
		const { op } = flowNow.current;
		const request = again ?? { ...base(), resolveToken: token };
		const req = { ...request, clientId: request.clientId ?? newClientId() };
		const p = sendMessage({
			req,
			queueExpected: queueMessage,
			transport:
				req.ids?.length === 1 && !req.resolveToken
					? (body) =>
							sendDirect(
								body,
								target.kind === "agent" ? target.agent.name : target.label,
							)
					: undefined,
			settledDraft: () => accept(revision),
			...(target.kind === "agent" ? { agentId: target.agent.id } : {}),
		});
		const shown = localSend(localId(req.clientId!)) !== null;
		if (shown && active.current === draft) {
			if (ta.current && draft.checkpoint().revision === revision) {
				draft.detach();
				draft.clear();
				clearField(ta.current);
			}
			step({ type: "shown", op });
		}
		const restore = () => {
			const open = openComposers.get(key);
			const current = open?.draft ?? draft;
			const field = open?.field();
			if (current.restoreDetached(revision) && field) {
				field.value = current.text;
				field.dispatchEvent(new Event("input", { bubbles: true }));
			}
		};
		try {
			const r = await p;
			if (shown && (r.drift || r.reconfirm)) restore();
			if (active.current !== draft) return;
			if (r.drift || r.reconfirm) {
				step({ type: "ask", op, dry: r });
				return;
			}
			if (!step({ type: "end", op, note: null })) return;
			if (r.localQueued) return;
			setLast({ id: r.messageId!, req, total: r.total });
			onSent?.(r, req);
		} catch (err) {
			if (err instanceof ProveCancelled && shown) return restore();
			if (active.current !== draft) return;
			step({
				type: "end",
				op,
				note:
					err instanceof ProveCancelled
						? null
						: {
								kind: "error",
								text: apiErrorText(err, "send the message"),
								retry: req,
							},
			});
		}
	};

	const commandAgent = composerCommandAgent(target, viaParent);
	const runSlash = async (line: string, fromDraft: boolean) => {
		if (!commandAgent || flowNow.current.kind !== "idle") return;
		const { revision } = draft.checkpoint();
		step({ type: "send" });
		const { op } = flowNow.current;
		const command = line.split(" ")[0]!;
		const end = (note: SendNote | null) => {
			if (active.current === draft) step({ type: "end", op, note });
		};
		try {
			const r = await api.runCommand(commandAgent.id, line);
			const ok = r.result === "ok";
			if (ok && fromDraft) accept(revision);
			end(
				ok
					? { kind: "ran", command, detail: r.detail }
					: {
							kind: "error",
							text: `${command} didn't run. ${r.detail ?? "The agent did not accept it."}`,
						},
			);
		} catch (err) {
			end(
				err instanceof ProveCancelled
					? null
					: { kind: "error", text: apiErrorText(err, `run ${command}`) },
			);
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
		if (
			(!text.trim() && !draft.ready().length) ||
			draft.blocked() ||
			flowNow.current.kind !== "idle" ||
			!ta.current
		)
			return;
		if (intercept.current?.(text, accept)) return;
		const line =
			commandAgent && !draft.asText.value && !draft.files.value.length
				? commandLine(text)
				: null;
		if (line && commandAgent) return runSlash(line, true);
		const files = draft.ready();
		if (
			viaParent &&
			files.length &&
			(target.kind !== "ids" ||
				!target.forwardAttachmentParent ||
				files.some((file) => !file.forwardRef))
		) {
			step({
				type: "refuse",
				text: "Remove the attachments or wait for forwarding to become available.",
			});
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
		if (
			target.kind === "agent" ||
			(target.kind === "ids" && target.ids.length === 1)
		)
			return doSend();
		step({ type: "check" });
		const { op } = flowNow.current;
		const fail = (text: string) =>
			void step({ type: "end", op, note: { kind: "error", text } });
		await preflightSend({
			req: base(),
			everyone,
			isCurrent: () => active.current === draft && flowNow.current.op === op,
			onEmpty: () => fail("No agents match."),
			onDirect: (r) => doSend(r.resolveToken),
			onConfirm: (dry) => void step({ type: "ask", op, dry }),
			onError: fail,
		});
	};

	const pendingSubmit = flow.kind === "checking" || flow.kind === "sending";
	const slot: ComposerSlotProps = {
		viaParent,
		runCommand: (line) => void runSlash(line, false),
		target,
		compact,
		busy: pendingSubmit,
		hasText,
		textarea: ta,
		draft,
		intercept,
	};
	const blocked = draft.blocked();
	const stopMode = showsStop(
		target.kind === "agent" ? target.agent : null,
		hasText,
		draft,
	);
	const busyRecipient =
		target.kind === "agent" && target.agent.status === "busy"
			? target.agent
			: null;
	const choices = choicesFor(busySteer ?? busyRecipient?.capabilities?.steer);
	const chat =
		target.kind === "agent" ||
		(target.kind === "ids" && (viaParent || !!target.workspaceAgent));
	// One delivery control on desktop (the chip) for every target. On the phone
	// a chat shows the chip; other targets pick the delivery in the "+" menu.
	const Timing = compact ? PhoneDelivery : PriorityChip;
	const timing =
		chat || !compact ? (
			<Timing choices={choices} value={priority} onChange={setPriority} />
		) : null;

	const submitBtn = !stopMode && (
		<PromptInputSubmit
			// The phone button is a circle, and grey when it is off. Utilities,
			// not CSS: the button's own rounded-md and bg-primary outrank component rules.
			className={
				compact
					? "send-btn m-send rounded-full! disabled:bg-[var(--ds-surface-3)]! disabled:text-[var(--ds-text-3)]! disabled:opacity-100!"
					: "send-btn"
			}
			pending={pendingSubmit}
			aria-label={sendLabel}
			title={
				blocked ?? (compact ? sendLabel : withKeys(sendLabel, ["mod", "enter"]))
			}
			disabled={
				!(
					(hasText || draft.ready().length > 0) &&
					!blocked &&
					flow.kind === "idle"
				)
			}
		>
			{!pendingSubmit ? (
				<ArrowUpIcon
					className={compact ? "size-[18px]" : "size-4"}
					strokeWidth={2.6}
				/>
			) : undefined}
		</PromptInputSubmit>
	);

	const bodyField = (
		<PromptInputBody>
			<PromptInputTextarea
				ref={ta}
				// A field under 16px makes iOS zoom the whole page on focus. A class,
				// not CSS: the Textarea's text-base md:text-sm utilities outrank
				// component rules.
				className={
					compact
						? "composer-input text-[length:max(16px,1rem)] md:text-[length:max(16px,1rem)]"
						: "composer-input"
				}
				placeholder={placeholder ?? (compact ? "Message" : "Message…")}
				aria-label="Message"
				aria-describedby={describedBy}
				enterKeyHint={compact ? "send" : undefined}
			/>
		</PromptInputBody>
	);

	return (
		<div
			className={`composer${compact ? " m-composer" : ""}`}
			// A prompt of this agent waits: the menus must not cover it (composer.css).
			data-prompt={prompt ? "" : undefined}
		>
			{header}
			<div className="goal-slot empty:hidden" />
			{deepLinkNotice && (
				<DeepLinkBanner
					notice={deepLinkNotice}
					onChange={(change) => {
						const field = ta.current;
						if (!field) return;
						field.value = change(field.value);
						field.dispatchEvent(new Event("input", { bubbles: true }));
						field.focus({ preventScroll: true });
					}}
					onDismiss={() => setDeepLinkNotice(null)}
				/>
			)}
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
			{compact ? (
				<ComposerActionsProvider value={actionsApi}>
					<div className="m-opts flex items-center gap-2 min-w-0 px-0.5 pb-1.5 empty:hidden">
						<Slot name="composer.controls" {...slot} />
						{timing}
					</div>
					<Slot name="composer.top" {...slot} />
					<PromptInput
						keepTextOnSubmit
						onSubmit={start}
						className="prompt m-prompt"
					>
						<ComposerPlus
							actions={actions}
							priorities={choices}
							hidePriorities={chat}
							priority={priority}
							onPriority={setPriority}
							expectReply={expectReply}
							onExpectReply={setExpectReply}
						/>
						<Slot name="composer.left" {...slot} />
						{bodyField}
						<Slot name="composer.right" {...slot} />
						{submitBtn}
						<Slot name="composer.end" {...slot} />
					</PromptInput>
				</ComposerActionsProvider>
			) : (
				<PromptInput keepTextOnSubmit onSubmit={start} className="prompt">
					<Slot name="composer.top" {...slot} />
					{bodyField}
					<PromptInputFooter className="composer-bar">
						<PromptInputTools className="composer-tools">
							<Slot name="composer.left" {...slot} />
							{timing}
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
						{submitBtn}
					</PromptInputFooter>
				</PromptInput>
			)}
			{flow.kind === "checking" && (
				<p className="muted small" role="status">
					Checking recipients…
				</p>
			)}
			{note?.kind === "ran" && (
				<p
					className="whitespace-pre-wrap [overflow-wrap:anywhere] overflow-x-hidden overflow-y-auto max-h-[20dvh] mt-1 mb-0 text-[var(--ds-text-3)] text-[length:var(--ds-text-caption)]"
					role="status"
				>
					{note.detail || (
						<>
							Ran <code>{note.command}</code> in{" "}
							{target.kind === "agent" ? target.agent.name : "the agent"}'s
							session
						</>
					)}
				</p>
			)}
			{note?.kind === "error" && (
				<SendError
					error={note.text}
					onRetry={note.retry && (() => void doSend(undefined, note.retry))}
				/>
			)}
			{flow.kind === "confirm" && (
				<SendConfirm
					dry={flow.dry}
					drift={flow.drift}
					everyone={everyone}
					onCancel={() => step({ type: "cancel" })}
					onConfirm={() => doSend(flow.dry.resolveToken)}
				/>
			)}
			{inlineReceipts && last && (
				<Receipts
					messageId={last.id}
					total={last.total}
					expectReply={last.req.expectReply ?? false}
					failuresOnly={bubbleReceipts}
					onResend={(ids) => resendFollowUp(last.req, ids, setLast)}
				/>
			)}
		</div>
	);
}

export const PhoneDelivery = lazy<Parameters<typeof PriorityChip>[0]>(
	() =>
		import("./composer/ComposerPlus.tsx").then((m) => ({
			default: m.PhoneDelivery,
		})),
	() => <span className="composer-chip w-24 ds-sk" aria-hidden="true" />,
);
const ComposerPlus = lazy(
	() => import("./composer/ComposerPlus.tsx"),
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

export function SendError({
	error,
	className = "error",
	onRetry,
}: {
	error: string | null | undefined;
	className?: string;
	onRetry?: () => void;
}) {
	if (!error) return null;
	return (
		<p className={className} role="alert">
			{error}
			{onRetry && (
				<>
					{" "}
					<button type="button" className="link" onClick={onRetry}>
						Retry
					</button>
				</>
			)}
		</p>
	);
}

export const Composer = observer(ComposerImpl);
export {
	ConfirmDialog,
	confirmTier,
	DeepLinkBanner,
	PRIORITY_HINT,
	PriorityPicker,
	Receipts,
	reconfirmText,
	resendFollowUp,
	SendConfirm,
	sendConfirmed,
	tierFor,
	WakeSummary,
};
