import {
	BellIcon,
	BrainIcon,
	CheckCheckIcon,
	ChevronRightIcon,
	CircleStopIcon,
	CornerDownRightIcon,
	FoldVerticalIcon,
	InfoIcon,
} from "lucide-react";
import { Collapsible } from "radix-ui";
import {
	createContext,
	lazy,
	memo,
	type ReactNode,
	Suspense,
	useContext,
	useId,
	useLayoutEffect,
	useMemo,
	useRef,
	useState,
	useSyncExternalStore,
} from "react";
import { attachedUploadId } from "../../../src/attached-text.ts";
import { describeCall } from "../../../src/transcripts/describe.ts";
import { applied } from "../../../src/transcripts/edit-pieces.ts";
import { visibleSystemTitle } from "../../../src/transcripts/system-title.ts";
import type { SubagentRow, TranscriptEvent } from "../api/types.ts";
import { observer } from "../base/signals.ts";
import { PluginMount } from "../components/PluginMount.tsx";
import { buildItems, type Item, isGap } from "../data/items.ts";
import { LOCAL_PREFIX, useLocalSend } from "../data/pending.ts";
import { AgentAvatar, harnessName } from "../ds/ui/agent-avatar.tsx";
import { splitAttached } from "../lib/attachments.ts";
import { chatExtensionsVersion, matchChatRenderer } from "../lib/chat-ext.ts";
import { clock, duration, fullDate, plural } from "../lib/format.ts";
import { linkPrs } from "../lib/links.ts";
import {
	type DetailLevel,
	detailLevel as detailLevelSignal,
} from "../lib/preferences.ts";
import { sentHere } from "../lib/sent.ts";
import { CodeBlock } from "../render/CodeBlock.tsx";
import { FileRefAgent } from "../render/file-ref.tsx";
import { InlineCode } from "../render/highlight.tsx";
import { MessageResponse } from "../render/message.tsx";
import { AttachedFiles } from "./AttachedFiles.tsx";
import { Checklist } from "./Checklist.tsx";
import { EventMedia, ImageThumb } from "./media.tsx";
import { bindMessage, type MessageAction } from "./message-action.ts";
import {
	APP_SENDER,
	type ChatMessage,
	messageText,
	peerFrom,
	toMessages,
	userAuthor,
} from "./messages.ts";
import { NoticeCard } from "./NoticeCard.tsx";
import {
	MessageParticipant,
	SubagentColors,
	SubagentDot,
	sendersOf,
} from "./subagent-colors.tsx";
import { ToolCard, toolKind } from "./ToolCard.tsx";
import { knownMessages, PulsarMessages } from "./tools/pulsar-messages.ts";
import {
	type TurnChanges as TurnChangeSet,
	turnSummaries,
} from "./turn-changes.ts";

const SubagentLink = lazy(() =>
	import("./SubagentLink.tsx").then((m) => ({ default: m.SubagentLink })),
);
const DeliveryNote = lazy(() =>
	import("./DeliveryNote.tsx").then((m) => ({ default: m.DeliveryNote })),
);
const TurnChanges = lazy(() =>
	import("./TurnChanges.tsx").then((m) => ({ default: m.TurnChanges })),
);

export type { MessageAction } from "./message-action.ts";
export type Variant = "phone" | "desktop";

export interface TranscriptProps {
	events: TranscriptEvent[];
	variant: Variant;
	agent?: {
		name: string;
		harness?: string | null;
		cwd?: string | null;
		id?: string;
		sessionId?: string | null;
		subagents?: { total: number };
		repoUrl?: string | null;
		state?: string;
	} | null;
	streamingIds?: ReadonlySet<string>;
	working?: boolean;
	className?: string;
	messageActions?: (msg: MessageAction) => ReactNode;
	promptAt?: { callId: string; node: ReactNode } | null;
	proposalAt?: { eventId: string; node: ReactNode } | null;
	subagent?: Pick<SubagentRow, "id" | "parentId"> & {
		rootSessionId?: string | null;
		rootName?: string;
	};
	detailLevel?: DetailLevel;
}

type Ctx = {
	variant: Variant;
	agent: TranscriptProps["agent"];
	actions?: TranscriptProps["messageActions"];
	promptAt?: TranscriptProps["promptAt"];
	proposalAt?: TranscriptProps["proposalAt"];
	lastSentId?: string;
	detailLevel: DetailLevel;
};
const NONE: ReadonlySet<string> = new Set();
const C = createContext<Ctx>({
	variant: "desktop",
	agent: null,
	detailLevel: 2,
});

interface StreamingSub {
	subscribe: (fn: () => void) => () => void;
	has: (id: string) => boolean;
}
const StreamingCtx = createContext<StreamingSub>({
	subscribe: () => () => {},
	has: () => false,
});
const useIsStreaming = (id: string) => {
	const sub = useContext(StreamingCtx);
	return useSyncExternalStore(
		sub.subscribe,
		() => sub.has(id),
		() => sub.has(id),
	);
};

const sentKey = (ev: TranscriptEvent) =>
	ev.pulsar?.messageId ?? (ev.id.startsWith(LOCAL_PREFIX) ? ev.id : undefined);
const hasNotice = (
	ev: TranscriptEvent,
): ev is TranscriptEvent & { notice: NonNullable<TranscriptEvent["notice"]> } =>
	!!ev.notice;
const textOf = (ev: TranscriptEvent) =>
	ev.images?.length || ev.documents?.length
		? ev.text.replace(/\[(image|document)\]/g, "").trim()
		: ev.text;

export const Transcript = memo(function Transcript({
	events,
	variant,
	agent,
	streamingIds = NONE,
	working,
	className,
	messageActions,
	promptAt,
	proposalAt,
	subagent,
	detailLevel: detailLevelProp,
}: TranscriptProps) {
	const subscribedDetail = useSyncExternalStore(
		(fn) => detailLevelSignal.subscribe(fn),
		() => detailLevelSignal.peek(),
		() => detailLevelSignal.peek(),
	);
	const activeDetailLevel: DetailLevel = detailLevelProp ?? subscribedDetail;
	const messages = useMemo(() => toMessages(buildItems(events)), [events]);
	const lastSentId = useMemo(() => {
		for (let i = messages.length - 1; i >= 0; i--) {
			const m = messages[i]!;
			if (
				(m.kind === "user" && m.ev.pulsar?.sender === "operator") ||
				(m.kind === "peer" && m.ev.pulsar?.sender === "app")
			)
				return sentKey(m.ev);
		}
		return undefined;
	}, [messages]);
	const busy = agent?.state === "busy" || agent?.state === "needs-you";
	const lastUser = messages.findLastIndex(
		(m) => m.kind === "user" || m.kind === "peer",
	);
	const turns = useMemo(
		() => turnSummaries(messages, agent?.cwd, busy),
		[messages, agent?.cwd, busy],
	);
	const known = useMemo(() => knownMessages(events), [events]);

	const streamingRef = useRef(streamingIds);
	const streamingListeners = useRef(new Set<() => void>());
	useLayoutEffect(() => {
		if (streamingRef.current === streamingIds) return;
		streamingRef.current = streamingIds;
		for (const l of streamingListeners.current) l();
	}, [streamingIds]);
	const streamingSub = useMemo<StreamingSub>(
		() => ({
			subscribe: (fn) => {
				streamingListeners.current.add(fn);
				return () => streamingListeners.current.delete(fn);
			},
			has: (id) => streamingRef.current.has(id),
		}),
		[],
	);

	const ctx = useMemo(
		() => ({
			variant,
			agent,
			actions: messageActions,
			promptAt,
			proposalAt,
			lastSentId,
			detailLevel: activeDetailLevel,
		}),
		[
			variant,
			agent?.id,
			!!agent?.subagents,
			agent?.name,
			agent?.harness,
			agent?.cwd,
			agent?.repoUrl,
			messageActions,
			promptAt,
			proposalAt,
			lastSentId,
			activeDetailLevel,
		],
	);
	const fileAgent = useMemo(
		() => (agent ? { id: agent.id, cwd: agent.cwd } : null),
		[agent?.id, agent?.cwd],
	);
	const senders = useMemo(() => sendersOf(events), [events]);
	const rootName = subagent ? subagent.rootName : agent?.name;
	const rootSessionId = subagent ? subagent.rootSessionId : agent?.sessionId;
	const colors = useMemo(
		() => ({
			agentId:
				subagent?.parentId ?? (agent?.id && agent.subagents ? agent.id : null),
			parentSubId: subagent?.id,
			rootSessionId,
			rootName,
			senders,
		}),
		[
			subagent?.parentId,
			subagent?.id,
			rootSessionId,
			rootName,
			agent?.id,
			!!agent?.subagents,
			senders,
		],
	);

	return (
		<StreamingCtx.Provider value={streamingSub}>
			<C.Provider value={ctx}>
				<FileRefAgent.Provider value={fileAgent}>
					<PulsarMessages.Provider value={known}>
						<SubagentColors.Provider value={colors}>
							<div
								className={`ds-conv ds-conv--${variant}${variant === "phone" ? " ds-phone" : ""}${className ? ` ${className}` : ""}`}
							>
								{messages.map((m, i) => (
									<MessageView
										key={m.id}
										m={m}
										prev={messages[i - 1]}
										finished={!!agent?.state && (!busy || i < lastUser)}
										changes={turns.get(m.id)}
									/>
								))}
								{working && <WorkingRow />}
							</div>
						</SubagentColors.Provider>
					</PulsarMessages.Provider>
				</FileRefAgent.Provider>
			</C.Provider>
		</StreamingCtx.Provider>
	);
});

function Time({ ts }: { ts: number }) {
	return ts ? (
		<time
			className="ds-time"
			dateTime={new Date(ts).toISOString()}
			title={fullDate(ts)}
		>
			{clock(ts)}
		</time>
	) : null;
}

const BubbleState = observer(function BubbleState({
	ev,
	last,
}: {
	ev: TranscriptEvent;
	last: boolean;
}) {
	const s = useLocalSend(ev.id);
	if (s?.state === "sending")
		return (
			<p className="ds-send-state muted small" data-send-state="sending">
				Sending…
			</p>
		);
	if (s?.state === "failed")
		return (
			<p
				className="ds-send-state ds-delivery is-failed small"
				role="alert"
				data-send-state="failed"
			>
				Not sent{s.error ? `: ${s.error}` : ""}.{" "}
				<button type="button" className="link" onClick={s.retry}>
					Retry
				</button>{" "}
				<button type="button" className="link" onClick={s.discard}>
					Delete
				</button>
			</p>
		);
	const mid = ev.pulsar?.messageId;
	if (!mid || !sentHere(mid)) return null;
	return (
		<Suspense
			fallback={
				last ? (
					<p className="ds-delivery" aria-live="polite" data-state="sent">
						Sent
					</p>
				) : null
			}
		>
			<DeliveryNote key={mid} messageId={mid} latest={last} />
		</Suspense>
	);
});

function Actions({ msg }: { msg: MessageAction }) {
	const { actions } = useContext(C);
	const node = msg.text && actions ? actions(msg) : null;
	return node ? <div className="ds-msg-actions msg-actions">{node}</div> : null;
}

function AuthorLine({ end, children }: { end?: boolean; children: ReactNode }) {
	const { variant } = useContext(C);
	const [open, setOpen] = useState(false);
	const cls = `ds-author${end ? " ds-author--end" : ""}`;
	if (variant !== "phone") return <div className={cls}>{children}</div>;
	return (
		<div
			className={`${cls} has-detail${open ? " is-open" : ""}`}
			role="button"
			tabIndex={0}
			onClick={() => setOpen(!open)}
			onKeyDown={(e) => {
				if (e.key === "Enter" || e.key === " ") {
					e.preventDefault();
					setOpen(!open);
				}
			}}
		>
			{children}
		</div>
	);
}

function itemSame(a: Item, b: Item): boolean {
	if (a === b) return true;
	if (a.t !== b.t || a.key !== b.key) return false;
	if (a.t === "tool")
		return (
			a.call === (b as typeof a).call && a.result === (b as typeof a).result
		);
	if (a.t === "task" || a.t === "side") {
		const bx = b as typeof a;
		return (
			a.steps === bx.steps &&
			(a.t === "side" ||
				(a.call === (bx as Extract<Item, { t: "task" }>).call &&
					a.result === (bx as Extract<Item, { t: "task" }>).result)) &&
			a.children.length === bx.children.length &&
			a.children.every((c, i) => itemSame(c, bx.children[i]!))
		);
	}
	return a.ev === (b as typeof a).ev;
}

function msgSame(a: ChatMessage, b: ChatMessage): boolean {
	if (a === b) return true;
	if (a.kind !== b.kind || a.id !== b.id) return false;
	if (a.kind === "assistant") {
		const ba = b as typeof a;
		return (
			a.ts === ba.ts &&
			a.parts.length === ba.parts.length &&
			a.parts.every((p, i) => itemSame(p, ba.parts[i]!))
		);
	}
	return a.ev === (b as typeof a).ev;
}

const MessageView = memo(
	function MessageView({
		finished,
		m,
		prev,
		changes,
	}: {
		m: ChatMessage;
		finished: boolean;
		prev?: ChatMessage;
		changes?: TurnChangeSet;
	}) {
		const { agent, variant, lastSentId } = useContext(C);
		// Native Codex deliveries can repeat routing metadata inside the body.
		// Only unwrap the known envelope when the event confirms the same sender.
		const envelope =
			m.kind === "peer" && m.ev.senderAddress && !m.ev.pulsar
				? /^Message Type: (MESSAGE|FINAL_ANSWER)\r?\nTask name: \/root[\w/]*\r?\nSender: (\/root[\w/]*)\r?\nPayload:[ \t]*\r?\n?/.exec(
						m.ev.text,
					)
				: null;
		const payload =
			envelope && m.kind === "peer" && envelope[2] === m.ev.senderAddress
				? textOf(m.ev).slice(envelope[0].length)
				: "";
		const message: MessageAction | null =
			m.kind === "system"
				? null
				: m.kind === "assistant"
					? {
							id: m.id,
							eventId: (m.parts.find((part) => part.t === "msg") ?? m.parts[0])!
								.key,
							kind: "assistant",
							text: messageText(m),
						}
					: {
							id: m.id,
							eventId: m.ev.id,
							kind: m.kind,
							text: payload || textOf(m.ev),
						};
		const ref = useMemo(
			() => (message ? bindMessage(message) : undefined),
			[message?.id, message?.eventId, message?.kind, message?.text],
		);

		if (m.kind === "system") return <SystemRow ev={m.ev} />;
		if (m.kind === "assistant") {
			return (
				<div
					ref={ref}
					className="assistant-msg ds-turn ds-turn--assistant"
					data-msg-id={m.id}
					data-ev-ids={m.parts.map((p) => p.key).join(" ")}
				>
					{prev?.kind !== "assistant" && (
						<div className="ds-author">
							<AgentAvatar harness={agent?.harness} size="xs" />
							<span className="ds-author-name">
								{agent?.name ?? harnessName(agent?.harness)}
							</span>
							<Time ts={m.ts} />
						</div>
					)}
					<div className="ds-parts">
						<TurnParts parts={m.parts} finished={finished} />
					</div>
					{changes && (
						<Suspense fallback={null}>
							<TurnChanges
								changes={changes}
								layout={variant === "desktop" ? "split" : "unified"}
								agentId={agent?.id}
							/>
						</Suspense>
					)}
					<Actions msg={message!} />
				</div>
			);
		}
		if (m.kind === "user") {
			const who = userAuthor(m.ev.from, m.ev.pulsar);
			return (
				<div
					ref={ref}
					className="ev msg r-user ds-turn ds-turn--user"
					data-msg-id={m.id}
					data-pulsar-id={who.messageId}
				>
					<AuthorLine end>
						<span className="ds-author-name" title={who.name}>
							{variant === "phone" && m.ev.pulsar?.sender === "operator"
								? "You"
								: who.name}
						</span>
						{who.via && (
							<span
								className="ds-author-via"
								title={
									who.messageId ? `Pulsar message ${who.messageId}` : undefined
								}
							>
								{who.via}
							</span>
						)}
						<Time ts={m.ev.ts} />
					</AuthorLine>
					<div
						className={`ds-bubble${m.ev.subtype ? ` is-${m.ev.subtype}` : ""}`}
					>
						<UserBody ev={m.ev} />
						<EventMedia ev={m.ev} />
					</div>
					<BubbleState ev={m.ev} last={sentKey(m.ev) === lastSentId} />
					<Actions msg={message!} />
				</div>
			);
		}
		if (hasNotice(m.ev))
			return (
				<NoticeCard ev={m.ev} ref={ref} actions={<Actions msg={message!} />} />
			);
		const app = m.ev.pulsar?.sender === "app";
		const name = app ? APP_SENDER : peerFrom(m.ev.from);
		const text = payload || textOf(m.ev);
		return (
			<div
				ref={ref}
				className={`ev peer ds-turn ds-turn--peer${app ? " is-app" : ""}`}
				data-msg-id={m.id}
				data-pulsar-id={m.ev.pulsar?.messageId}
			>
				<AuthorLine>
					{m.ev.senderAddress && !app ? (
						<MessageParticipant
							address={m.ev.senderAddress}
							senderName={name}
						/>
					) : (
						<>
							{!app && <AgentAvatar harness={name.split("@")[0]} size="xs" />}
							<span className="ds-author-name" title={name}>
								{name}
							</span>
						</>
					)}
					{payload && envelope?.[1] === "FINAL_ANSWER" && (
						<span className="ds-notice-label is-ok">Final reply</span>
					)}
					<span
						className="ds-author-via"
						title={
							m.ev.pulsar?.messageId
								? `Pulsar message ${m.ev.pulsar.messageId}`
								: undefined
						}
					>
						{app
							? m.ev.pulsar?.machine
								? `on ${m.ev.pulsar.machine}`
								: "Pulsar app"
							: "Another agent"}
					</span>
					<Time ts={m.ev.ts} />
				</AuthorLine>
				<div className="ds-peer-body">
					<span className="sr-only">from {name}</span>
					{text && <TextWithFiles text={text} event={m.ev} />}
					<EventMedia ev={m.ev} />
				</div>
				{app && <BubbleState ev={m.ev} last={sentKey(m.ev) === lastSentId} />}
				{m.ev.relatedChildKey && <ChildLink childKey={m.ev.relatedChildKey} />}
				<Actions msg={message!} />
			</div>
		);
	},
	(a, b) =>
		a.finished === b.finished &&
		a.changes === b.changes &&
		(a.prev?.kind !== "assistant") === (b.prev?.kind !== "assistant") &&
		msgSame(a.m, b.m),
);

const subscribeChatExt = (fn: () => void) =>
	chatExtensionsVersion.subscribe(fn);
const getChatExtVer = () => chatExtensionsVersion.peek();

function TurnParts({ parts, finished }: { parts: Item[]; finished: boolean }) {
	const { promptAt, agent, detailLevel } = useContext(C);
	useSyncExternalStore(subscribeChatExt, getChatExtVer, getChatExtVer);
	const rows: ReactNode[] = [];
	const routine = (p: Item) =>
		p.t === "tool" &&
		p.call &&
		applied(p.call, p.result) &&
		p.call.tool &&
		!matchChatRenderer({
			kind: "tool",
			toolName: p.result?.tool?.name ?? p.call.tool.name,
			agent: agent
				? { id: agent.id, name: agent.name, harness: agent.harness }
				: null,
			event: p.call as unknown as Record<string, unknown>,
		}) &&
		!["message", "question", "plan", "todo", "task", "advisor"].includes(
			toolKind(
				p.call.tool.name,
				p.result?.tool?.protocolKind ?? p.call.tool.protocolKind,
			),
		) &&
		(!promptAt || p.call.tool?.callId !== promptAt.callId) &&
		!p.call.relatedChildKey &&
		!p.result?.relatedChildKey &&
		!p.call.tool?.detail?.spawnedChildKey &&
		!p.call.images?.length &&
		!p.call.documents?.length &&
		!p.result?.tool?.detail?.spawnedChildKey &&
		!p.result?.images?.length &&
		!p.result?.documents?.length;

	// Detail Level 1: answers & outputs only (hide routine tool/thinking summaries).
	if (detailLevel === 1) {
		let hidden = 0;
		for (let i = 0; i < parts.length; i++) {
			const part = parts[i]!;
			const isRoutineThinking =
				part.t === "thinking" &&
				!part.ev.images?.length &&
				!part.ev.documents?.length;
			if (isRoutineThinking || routine(part)) {
				hidden++;
				continue;
			}
			rows.push(<PartView key={part.key} part={part} next={parts[i + 1]} />);
		}
		if (hidden > 0) {
			rows.unshift(
				<div
					key={`omitted-${parts[0]?.key ?? "0"}`}
					className="ds-detail-omitted text-[12px] text-[var(--ds-text-3)]"
					data-detail-level="1"
				>
					{hidden} step{hidden === 1 ? "" : "s"} hidden
				</div>,
			);
		}
		return rows;
	}

	// Detail Levels 3 & 4: no folding; level 3 keeps blocks collapsible closed,
	// level 4 expands thinking & tool steps inline.
	if (detailLevel === 3 || detailLevel === 4) {
		for (let i = 0; i < parts.length; i++) {
			const part = parts[i]!;
			rows.push(<PartView key={part.key} part={part} next={parts[i + 1]} />);
		}
		return rows;
	}

	// Detail Level 2 (default): compact "Worked for…" / action group summary.
	for (let i = 0; i < parts.length; ) {
		const start = i;
		// Fold only completed work. Count calls, not the reasoning between
		// them, and keep the last result time for an accurate duration.
		let actions = 0;
		let afterLast = start;
		let end = 0;
		while (finished && i < parts.length) {
			const part = parts[i]!;
			if (
				part.t === "thinking" &&
				!part.ev.images?.length &&
				!part.ev.documents?.length
			) {
				i++;
				continue;
			}
			if (!routine(part)) break;
			actions++;
			afterLast = i + 1;
			end = part.t === "tool" ? (part.result?.ts ?? tsOf(part) ?? 0) : 0;
			i++;
		}
		if (actions >= 3) i = afterLast;
		if (i === start) i++;
		const cards = parts
			.slice(start, i)
			.map((p, n) => (
				<PartView key={p.key} part={p} next={parts[start + n + 1]} />
			));
		if (actions < 3) rows.push(...cards);
		else {
			const elapsed = end - (tsOf(parts[start]) ?? end);
			rows.push(
				<details className="ds-work-group" key={parts[start]!.key}>
					<summary>
						<CheckCheckIcon aria-hidden="true" />
						{actions} actions
						{elapsed >= 1000 && <span>{duration(elapsed)}</span>}
						<ChevronRightIcon aria-hidden="true" className="ds-tool-chev" />
					</summary>
					{cards}
				</details>,
			);
		}
	}
	return rows;
}

const tsOf = (p: Item | undefined) =>
	!p
		? undefined
		: p.t === "tool"
			? (p.call ?? p.result)?.ts
			: p.t === "task"
				? p.call.ts
				: p.t === "side"
					? undefined
					: p.ev.ts;

function ChildLink({
	recipient,
	callId,
	childKey,
}: {
	callId?: string;
	childKey?: string;
	recipient?: boolean;
}) {
	const group = useContext(SubagentColors);
	const { agent } = useContext(C);
	const root = group.agentId ?? agent?.id;
	return root && (callId || childKey) ? (
		<Suspense fallback={null}>
			<SubagentLink
				recipient={recipient}
				agentId={root}
				parentSubId={group.parentSubId}
				callId={callId}
				childKey={childKey}
			/>
		</Suspense>
	) : null;
}

function MsgPart({ part }: { part: Extract<Item, { t: "msg" }> }) {
	const { agent, proposalAt } = useContext(C);
	const live = useIsStreaming(part.ev.id);
	const raw = textOf(part.ev);
	const text =
		part.ev.role === "assistant" ? linkPrs(raw, agent?.repoUrl) : raw;
	return (
		<div
			className={`ev msg r-${part.ev.role} ds-prose${live ? " streaming" : ""}`}
			data-ev-id={part.ev.id}
		>
			{part.ev.checklist ? (
				<Checklist
					items={part.ev.checklist}
					omitted={part.ev.checklistOmitted}
				/>
			) : (
				text && (
					<MessageResponse
						isAnimating={live}
						caret={live ? "circle" : undefined}
						applyChatTransforms
						chatTransformContext={{
							role: part.ev.role,
							agent: agent
								? { id: agent.id, name: agent.name, harness: agent.harness }
								: null,
							isStreaming: live,
						}}
					>
						{text}
					</MessageResponse>
				)
			)}
			<EventMedia ev={part.ev} />
			{proposalAt?.eventId === part.ev.id && proposalAt.node}
		</div>
	);
}

function ThinkingPart({
	part,
	end,
}: {
	part: Extract<Item, { t: "thinking" }>;
	end?: number;
}) {
	const { agent, detailLevel } = useContext(C);
	const live = useIsStreaming(part.ev.id);
	return (
		<ReasoningRow
			text={textOf(part.ev)}
			media={part.ev}
			live={live}
			harness={agent?.harness}
			hidden={part.ev.subtype === "hidden"}
			ms={end && end > part.ev.ts ? end - part.ev.ts : undefined}
			defaultOpen={detailLevel === 4}
		/>
	);
}

const PartView = memo(
	function PartView({ part, next }: { part: Item; next?: Item }) {
		const { variant, agent, promptAt, detailLevel } = useContext(C);
		useSyncExternalStore(subscribeChatExt, getChatExtVer, getChatExtVer);
		switch (part.t) {
			case "msg":
				return <MsgPart part={part} />;
			case "thinking":
				return <ThinkingPart part={part} end={tsOf(next)} />;
			case "peer":
			case "system":
				return <SystemRow ev={part.ev} />;
			case "tool": {
				const toolName = part.result?.tool?.name ?? part.call?.tool?.name;
				const matchCtx = {
					kind: "tool" as const,
					toolName,
					agent: agent
						? { id: agent.id, name: agent.name, harness: agent.harness }
						: null,
					event: (part.call ?? part.result ?? {}) as unknown as Record<
						string,
						unknown
					>,
				};
				const custom = matchChatRenderer(matchCtx);
				if (custom) {
					const node = (
						<PluginMount
							label={custom.id}
							mount={custom.mount as never}
							props={matchCtx}
						/>
					);
					return promptAt && part.call?.tool?.callId === promptAt.callId ? (
						<>
							{node}
							{promptAt.node}
						</>
					) : (
						node
					);
				}
				const recipient = part.call?.relatedChildKey;
				const card = (
					<ToolCard
						item={part}
						childLink={
							part.result &&
							!part.result.tool?.isError &&
							(recipient ||
								part.result.tool?.detail?.spawnedChildKey ||
								(part.result.tool?.name ?? part.call?.tool?.name) ===
									"invoke_subagent") ? (
								<ChildLink
									childKey={
										recipient ?? part.result.tool?.detail?.spawnedChildKey
									}
									recipient={!!recipient}
									callId={part.call?.tool?.callId ?? part.result.tool?.callId}
								/>
							) : undefined
						}
						harness={agent?.harness}
						agentCwd={agent?.cwd}
						layout={variant === "desktop" ? "split" : "unified"}
						defaultOpen={detailLevel === 4}
						renderImages={(ev) => <EventMedia ev={ev} />}
					/>
				);
				return promptAt && part.call?.tool?.callId === promptAt.callId ? (
					<>
						{card}
						{promptAt.node}
					</>
				) : (
					card
				);
			}
			case "task":
			case "side": {
				const isTask = part.t === "task";
				const tool = isTask ? part.call.tool : undefined;
				return (
					<SubagentCard
						title={
							isTask
								? describeCall(tool?.name ?? "Task", tool?.input).target
										?.text || "Subagent"
								: "Subagent"
						}
						mark={
							isTask ? (
								<SubagentDot
									name={taskName(tool?.input)}
									callId={tool?.callId ?? null}
								/>
							) : undefined
						}
						steps={part.steps}
						callId={tool?.callId}
						tool={tool?.name}
						running={isTask ? !part.result && !tool?.done : undefined}
						result={isTask ? part.result?.text : undefined}
						failed={
							isTask
								? !!(part.result?.tool?.isError ?? tool?.isError)
								: undefined
						}
						link={
							isTask ? (
								<ChildLink
									callId={tool?.callId}
									childKey={part.result?.tool?.detail?.spawnedChildKey}
								/>
							) : undefined
						}
					>
						{part.children.map((c, i) => (
							<PartView key={c.key} part={c} next={part.children[i + 1]} />
						))}
					</SubagentCard>
				);
			}
		}
	},
	(a, b) => itemSame(a.part, b.part) && tsOf(a.next) === tsOf(b.next),
);

export function ReasoningRow({
	text,
	media,
	live,
	ms,
	hidden,
	harness,
	defaultOpen = false,
}: {
	text: string;
	media?: TranscriptEvent;
	live?: boolean;
	ms?: number;
	hidden?: boolean;
	harness?: string | null;
	defaultOpen?: boolean;
}) {
	const [why, setWhy] = useState(false);
	const noteId = useId();
	const label = live
		? "Thinking"
		: ms && ms >= 1000
			? `Thought for ${duration(ms)}`
			: "Thought";
	const title = (
		<>
			<BrainIcon aria-hidden="true" className="ds-reason-icon" />
			<span className={live ? "ds-shimmer" : undefined}>{label}</span>
		</>
	);
	if (
		hidden ||
		(!text.trim() && !media?.images?.length && !media?.documents?.length)
	) {
		const note =
			harness === "claude"
				? "Enable showThinkingSummaries in Claude Code to save future summaries."
				: harness === "codex"
					? "Codex did not save a summary for this step with the current model and settings."
					: "The agent did not provide a readable summary for this step.";
		return (
			<div className="ev thinking ds-reason is-hidden">
				<div className="ds-reason-head">
					{title}
					{!live && (
						<button
							type="button"
							className="ds-reason-info"
							aria-label="Why is there no thinking to show?"
							aria-expanded={why}
							aria-controls={noteId}
							title={note}
							onClick={() => setWhy(!why)}
						>
							<InfoIcon aria-hidden="true" />
						</button>
					)}
				</div>
				{why && (
					<p className="ds-reason-note" id={noteId} role="note">
						{note}
					</p>
				)}
			</div>
		);
	}
	return (
		<Collapsible.Root
			// Radix reads defaultOpen only at mount, and the detail level changes it.
			key={String(!!defaultOpen)}
			className="ev thinking ds-reason"
			defaultOpen={defaultOpen}
		>
			<Collapsible.Trigger className="ds-reason-head">
				{title}
				<ChevronRightIcon aria-hidden="true" className="ds-reason-chev" />
			</Collapsible.Trigger>
			<Collapsible.Content className="ds-reason-body">
				{text && <MessageResponse>{text}</MessageResponse>}
				{media && <EventMedia ev={media} />}
			</Collapsible.Content>
		</Collapsible.Root>
	);
}

function taskName(input: unknown): string | null {
	const a =
		input && typeof input === "object"
			? (input as Record<string, unknown>)
			: {};
	for (const k of ["name", "description"]) {
		const v = a[k];
		if (typeof v === "string" && v.trim()) return v;
	}
	return null;
}

export function SubagentCard({
	callId,
	title,
	mark,
	steps,
	running,
	result,
	failed,
	tool,
	link,
	children,
}: {
	callId?: string;
	title: string;
	mark?: ReactNode;
	link?: ReactNode;
	tool?: string;
	steps: number;
	running?: boolean;
	result?: string;
	failed?: boolean;
	children: ReactNode;
}) {
	const background = !!result && /^Async agent launched/i.test(result);
	return (
		<Collapsible.Root
			className={`ev tool task ds-tool ds-task k-task${failed ? " is-error" : ""}`}
			data-tool={tool}
			data-call-id={callId}
		>
			<Collapsible.Trigger className="ds-tool-head">
				<span className="ds-tool-icon" aria-hidden="true">
					<CornerDownRightIcon />
				</span>
				<span className="ds-tool-verb">Subagent</span>
				<span className="ds-tool-main">
					{mark}
					<span className="ds-tool-target">{title}</span>
				</span>
				<span className="ds-tool-meta">
					{(steps > 0 || background || failed) && (
						<span className={`ds-tool-sum${failed ? " is-error" : ""}`}>
							{steps > 0 && <span>{plural(steps, "step")}</span>}
							{background && <span>In background</span>}
							{failed && <span>Failed</span>}
						</span>
					)}
				</span>
				<span className="ds-tool-state" aria-hidden="true">
					{running ? <span className="ds-spin" /> : null}
				</span>
				{running && <span className="sr-only">, running</span>}
				<ChevronRightIcon className="ds-tool-chev" aria-hidden="true" />
			</Collapsible.Trigger>
			<Collapsible.Content className="pt-1 px-2.5 pb-3">
				{link}
				<div className="flex flex-col gap-[var(--ds-space-2)] pl-2 border-l-[1.5px] border-[var(--ds-border)] text-[length:var(--ds-text-body)] [&_.ds-parts>.ds-tool+.ds-tool]:mt-0">
					{children}
				</div>
				{result && !background && (
					<div className="ds-task-result mt-2.5 px-3 py-2.5 rounded-[var(--ds-radius-md)] bg-[var(--ds-surface)] shadow-[inset_0_0_0_1px_var(--ds-border)] text-[length:var(--ds-text-body)]">
						<span className="block mb-0.5 text-[var(--ds-text-3)] text-[length:var(--ds-text-caption)] font-semibold">
							Result
						</span>
						<MessageResponse>{result}</MessageResponse>
					</div>
				)}
			</Collapsible.Content>
		</Collapsible.Root>
	);
}

export function WorkingRow({ label = "Working" }: { label?: string }) {
	return (
		<div className="working ds-working" role="status">
			<span className="ds-dots" aria-hidden="true">
				<i />
				<i />
				<i />
			</span>
			<span>{label}…</span>
		</div>
	);
}

export function TranscriptImage({
	image,
}: {
	image: NonNullable<TranscriptEvent["images"]>[number];
}) {
	return <ImageThumb image={image} />;
}

function TextWithFiles({
	text,
	event,
}: {
	text: string;
	event: TranscriptEvent;
}) {
	const { text: body, files: attached } = splitAttached(text);
	const shown = new Set(
		[...(event.images ?? []), ...(event.documents ?? [])].flatMap((media) =>
			media.id.startsWith("outgoing:") ? [media.id.split(":")[2]] : [],
		),
	);
	const files = attached.filter(
		(file) => !shown.has(attachedUploadId(file.path)),
	);
	return (
		<>
			{body && <MessageResponse>{body}</MessageResponse>}
			{files.length > 0 && <AttachedFiles files={files} />}
		</>
	);
}

function UserBody({ ev }: { ev: TranscriptEvent }) {
	const text = textOf(ev);
	if (!text) return null;
	if (ev.subtype === "command") {
		const [cmd, ...rest] = text.split(" ");
		return (
			<p className="ds-slash !m-0">
				<code className="font-mono font-semibold">{cmd}</code>
				{rest.length > 0 && <span> {rest.join(" ")}</span>}
			</p>
		);
	}
	if (ev.subtype === "shell")
		return (
			<p className="ds-user-shell flex gap-2 !m-0 font-mono text-[length:var(--ds-text-code)]">
				<span className="ds-term-prompt" aria-hidden="true">
					$
				</span>
				<InlineCode
					code={text}
					lang="bash"
					className="ds-user-shell-cmd whitespace-pre-wrap [overflow-wrap:anywhere]"
				/>
			</p>
		);
	return <TextWithFiles text={text} event={ev} />;
}

function JobDetails({
	dataAttr,
	id,
	label,
	body,
}: {
	dataAttr: "msg" | "ev";
	id: string;
	label: ReactNode;
	body: string;
}) {
	const attr =
		dataAttr === "msg" ? { "data-msg-id": id } : { "data-ev-id": id };
	return (
		<details className="ev ds-job-result" {...attr}>
			<summary>
				{label}
				<ChevronRightIcon className="ds-job-chevron" aria-hidden="true" />
			</summary>
			<pre>{body}</pre>
		</details>
	);
}

function DividerRow({
	id,
	cls,
	children,
}: {
	id: string;
	cls: string;
	children: ReactNode;
}) {
	return (
		<div data-ev-id={id} className={`ev ${cls}`} role="separator">
			<span>{children}</span>
		</div>
	);
}

export function SystemRow({ ev }: { ev: TranscriptEvent }) {
	if (ev.notice?.type === "background_job") {
		const label = (
			<>
				<BellIcon
					className="ds-notice-icon flex-none size-[13px] text-[var(--ds-text-3)]"
					aria-hidden="true"
				/>
				{visibleSystemTitle(ev)}
			</>
		);
		return ev.text ? (
			<JobDetails dataAttr="msg" id={ev.id} label={label} body={ev.text} />
		) : (
			<div className="ev ds-job-result" role="status" data-msg-id={ev.id}>
				{label}
			</div>
		);
	}
	if (hasNotice(ev)) return <NoticeCard ev={ev} />;
	if (ev.compactionSummary || ev.compactionError) {
		return (
			<JobDetails
				dataAttr="ev"
				id={ev.id}
				label={
					<>
						<FoldVerticalIcon aria-hidden="true" />
						{visibleSystemTitle(ev) ?? ev.text}
					</>
				}
				body={[ev.compactionSummary, ev.compactionError]
					.filter(Boolean)
					.join("\n\n")}
			/>
		);
	}
	const failed = ev.subtype === "turn_error";
	if (
		failed ||
		(/^(?:individual quota reached|rate limit exceeded|usage limit reached)\b/i.test(
			ev.text,
		) &&
			!ev.subtype)
	)
		return (
			<div
				className={
					failed ? "ev system ds-limit is-error" : "ev system ds-limit"
				}
				data-ev-id={ev.id}
			>
				<div className="ds-author">
					<InfoIcon size={16} aria-hidden="true" />
					<strong>{failed ? "Turn failed" : "Usage limit"}</strong>
					<Time ts={ev.ts} />
				</div>
				{ev.text}
			</div>
		);
	if (isGap(ev))
		return (
			<DividerRow id={ev.id} cls="gap ds-divider">
				Some events were skipped
			</DividerRow>
		);
	switch (ev.subtype) {
		case "interrupted":
			return (
				<DividerRow id={ev.id} cls="system ds-divider is-interrupted">
					<CircleStopIcon aria-hidden="true" />
					{visibleSystemTitle(ev)}
				</DividerRow>
			);
		case "compacted":
			return (
				<DividerRow id={ev.id} cls="system ds-divider is-compacted">
					<FoldVerticalIcon aria-hidden="true" />
					{visibleSystemTitle(ev)}
				</DividerRow>
			);
		case "task":
			return (
				<div
					data-ev-id={ev.id}
					className="ev system ds-system ds-notice flex items-center gap-2 [&>svg]:flex-none [&>svg]:size-3.5 [&>svg]:text-[var(--ds-text-3)]"
					role="status"
				>
					<BellIcon aria-hidden="true" />
					<span>{ev.text}</span>
					{ev.relatedChildKey && <ChildLink childKey={ev.relatedChildKey} />}
				</div>
			);
		case "command":
		case "shell":
			return (
				<div data-ev-id={ev.id} className="ev system ds-system-out min-w-0">
					<CodeBlock
						code={ev.text}
						tone="terminal"
						title={ev.subtype === "shell" ? "Shell output" : "Command output"}
						maxLines={10}
					/>
				</div>
			);
		default:
			return (
				<div data-ev-id={ev.id} className="ev system ds-system">
					{ev.text}
				</div>
			);
	}
}
