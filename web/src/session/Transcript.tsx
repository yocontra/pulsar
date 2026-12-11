/**
 * The shared conversation renderer (phone and desktop). Pure: it draws the
 * events it is given and fetches nothing but images. Data, paging, live
 * updates and the composer belong to the caller (see ConversationView for
 * the scroll container and jump-to-latest).
 */
import {
	BellIcon,
	BrainIcon,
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
import { MessageResponse } from "../components/ai-elements/message.tsx";
import { AgentAvatar, harnessName } from "../components/ui/agent-avatar.tsx";
import { LOCAL_PREFIX, useLocalSend } from "../data/pending.ts";
import { splitAttached } from "../lib/attachments.ts";
import { clock, duration, fullDate, plural } from "../lib/format.ts";
import { linkPrs } from "../lib/links.ts";
import { sentHere } from "../lib/sent.ts";
import { observer } from "../lib/signals.ts";
import { AttachedFiles } from "./AttachedFiles.tsx";
import { Checklist } from "./Checklist.tsx";
import { CodeBlock } from "./CodeBlock.tsx";
import { FileRefAgent } from "./file-ref.tsx";
import { InlineCode } from "./highlight.tsx";
import { buildItems, type Item, isGap } from "./items.ts";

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
import { ToolCard } from "./ToolCard.tsx";
import { knownMessages, PulsarMessages } from "./tools/pulsar-messages.ts";
import {
	type TurnChanges as TurnChangeSet,
	turnSummaries,
} from "./turn-changes.ts";

/**
 * Loaded only when a card needs it: it reads the app's data layer and
 * router, which this renderer (also used outside the app) must not load.
 */
const SubagentLink = lazy(() =>
	import("./SubagentLink.tsx").then((m) => ({ default: m.SubagentLink })),
);
// The bubble's delivery state reads receipts (the data layer): lazy, so the
// renderer itself imports none of it.
const DeliveryNote = lazy(() =>
	import("./DeliveryNote.tsx").then((m) => ({ default: m.DeliveryNote })),
);
// The end-of-turn change summary and its diffs: loaded with the first turn that edited files.
const TurnChanges = lazy(() =>
	import("./TurnChanges.tsx").then((m) => ({ default: m.TurnChanges })),
);

export type { MessageAction } from "./message-action.ts";

export type Variant = "phone" | "desktop";

export interface TranscriptProps {
	events: TranscriptEvent[];
	variant: Variant;
	/** The agent whose session this is: names and marks its turns. */
	agent?: {
		name: string;
		harness?: string | null;
		cwd?: string | null;
		/** Set for an agent row: its subagents' pages are linked from their cards. */
		id?: string;
		sessionId?: string | null;
		subagents?: { total: number };
		/** The agent's repo page: `#1234` in its prose links to that PR. */
		repoUrl?: string | null;
		/** `busy`: the last turn is still going (its change summary waits). */
		state?: string;
	} | null;
	/** Ids of events whose text is still growing (streaming). */
	streamingIds?: ReadonlySet<string>;
	/** The agent is working on a reply that hasn't produced text yet. */
	working?: boolean;
	className?: string;
	/**
	 * A message's actions (copy...), each platform its own way: called for
	 * every turn with text; whatever it returns renders in the turn's
	 * `.ds-msg-actions` slot (desktop: a hover/focus button). Without it the turn
	 * has no inline buttons. Phone actions use the long-press menu.
	 */
	messageActions?: (msg: MessageAction) => ReactNode;
	/** A prompt card shown right after the tool call that raised it. */
	promptAt?: { callId: string; node: ReactNode } | null;
	/** The action attached to a Codex plan already shown as a message. */
	proposalAt?: { eventId: string; node: ReactNode } | null;
	/**
	 * The agent whose subagent list colors the subagent names here, when it
	 * is not `agent` (a subagent's page: its parent, for its siblings).
	 */
	subagent?: Pick<SubagentRow, "id" | "parentId"> & {
		rootSessionId?: string | null;
		rootName?: string;
	};
}

type Ctx = {
	variant: Variant;
	agent: TranscriptProps["agent"];
	actions?: TranscriptProps["messageActions"];
	promptAt?: TranscriptProps["promptAt"];
	proposalAt?: TranscriptProps["proposalAt"];
	/** The operator's last sent message: its bubble shows the delivery state. */
	lastSentId?: string;
};
const NONE: ReadonlySet<string> = new Set();
const C = createContext<Ctx>({
	variant: "desktop",
	agent: null,
});

interface StreamingSub {
	subscribe: (fn: () => void) => () => void;
	has: (id: string) => boolean;
}
const StreamingCtx = createContext<StreamingSub>({
	subscribe: () => () => {},
	has: () => false,
});
function useIsStreaming(id: string): boolean {
	const sub = useContext(StreamingCtx);
	return useSyncExternalStore(
		sub.subscribe,
		() => sub.has(id),
		() => sub.has(id),
	);
}

/** The transcript as chat: turns, bubbles, tool cards, reasoning. */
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
}: TranscriptProps) {
	const messages = useMemo(() => toMessages(buildItems(events)), [events]);
	const lastSentId = useMemo(() => {
		for (let i = messages.length - 1; i >= 0; i--) {
			const m = messages[i]!;
			// The operator's sends: proven (their own turn) or not (the app's).
			// An optimistic line counts too (keyed by its own id until stamped).
			if (m.kind === "user" && m.ev.pulsar?.sender === "operator")
				return sentKey(m.ev);
			if (m.kind === "peer" && m.ev.pulsar?.sender === "app")
				return sentKey(m.ev);
		}
		return undefined;
	}, [messages]);
	// The last turn is still going: working, or stopped on a prompt for you.
	const busy = agent?.state === "busy" || agent?.state === "needs-you";
	const lastUser = messages.findLastIndex(
		(m) => m.kind === "user" || m.kind === "peer",
	);
	const turns = useMemo(
		() => turnSummaries(messages, agent?.cwd, busy),
		[messages, agent?.cwd, busy],
	);
	// Pulsar messages by id: respond cards name the sender of what they answer.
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
		}),
		[
			variant,
			// The fields the cards read (the row itself changes on every update).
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

// ------------------------------------------------------------------ authorship

function Time({ ts }: { ts: number }) {
	if (!ts) return null;
	return (
		<time
			className="ds-time"
			dateTime={new Date(ts).toISOString()}
			title={fullDate(ts)}
		>
			{clock(ts)}
		</time>
	);
}

/** Which sent message a bubble is: its Pulsar message id, else an optimistic line's own id. */
const sentKey = (ev: TranscriptEvent): string | undefined =>
	ev.pulsar?.messageId ?? (ev.id.startsWith(LOCAL_PREFIX) ? ev.id : undefined);

/**
 * The one line under a sent bubble, one state machine: an optimistic send
 * (data/pending.ts) says "Sending…", or "Not sent" with Retry and Delete
 * (it never reached the daemon); once the daemon accepted it (the message id is known), the
 * operator's sent bubble shows its receipt while it needs attention (DeliveryNote: Sent →
 * Delivered → Read → Replied). The echo that replaces the optimistic line
 * keeps the same message id, so the note carries over.
 */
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
	// Only this tab's own sends: an old or foreign message's receipts may be gone.
	if (!mid || !sentHere(mid)) return null;
	return (
		<Suspense fallback={last ? <SentPlaceholder /> : null}>
			<DeliveryNote key={mid} messageId={mid} latest={last} />
		</Suspense>
	);
});

function SentPlaceholder() {
	return (
		<p className="ds-delivery" aria-live="polite" data-state="sent">
			Sent
		</p>
	);
}

/** The platform's actions for a turn with text (see `messageActions`). */
function Actions({ msg }: { msg: MessageAction }) {
	const { actions } = useContext(C);
	const node = msg.text && actions ? actions(msg) : null;
	return node ? <div className="ds-msg-actions msg-actions">{node}</div> : null;
}

/**
 * An author line: one line, never wrapped. The name truncates with an
 * ellipsis, the time never does. On the phone the detail ("via Pulsar on
 * studio", "Another agent") hides behind a tap on the line.
 */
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
	switch (a.t) {
		case "msg":
		case "thinking":
		case "peer":
		case "system":
			return a.ev === (b as typeof a).ev;
		case "tool":
			return (
				a.call === (b as typeof a).call && a.result === (b as typeof a).result
			);
		case "task": {
			const bt = b as typeof a;
			return (
				a.call === bt.call &&
				a.result === bt.result &&
				a.steps === bt.steps &&
				a.children.length === bt.children.length &&
				a.children.every((c, i) => itemSame(c, bt.children[i]!))
			);
		}
		case "side": {
			const bs = b as typeof a;
			return (
				a.steps === bs.steps &&
				a.children.length === bs.children.length &&
				a.children.every((c, i) => itemSame(c, bs.children[i]!))
			);
		}
	}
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

function useBindMessage(message: MessageAction | null) {
	return useMemo(
		() => (message ? bindMessage(message) : undefined),
		[message?.id, message?.eventId, message?.kind, message?.text],
	);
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
		/** What the turn this message ends changed (its last assistant message only). */
		changes?: TurnChangeSet;
	}) {
		const { agent, variant, lastSentId } = useContext(C);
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
							text: textOf(m.ev),
						};
		const ref = useBindMessage(message);
		switch (m.kind) {
			case "user": {
				const who = userAuthor(m.ev.from, m.ev.pulsar);
				// The phone's short form: the operator is "You".
				const name =
					variant === "phone" && m.ev.pulsar?.sender === "operator"
						? "You"
						: who.name;
				return (
					<div
						ref={ref}
						className="ev msg r-user ds-turn ds-turn--user"
						data-msg-id={m.id}
						data-pulsar-id={who.messageId}
					>
						<AuthorLine end>
							<span className="ds-author-name" title={who.name}>
								{name}
							</span>
							{who.via && (
								<span
									className="ds-author-via"
									title={
										who.messageId
											? `Pulsar message ${who.messageId}`
											: undefined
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
			case "peer": {
				const app = m.ev.pulsar?.sender === "app";
				const name = app ? APP_SENDER : peerFrom(m.ev.from);
				const text = textOf(m.ev);
				if (hasNotice(m.ev))
					return (
						<NoticeCard
							ev={m.ev}
							ref={ref}
							actions={<Actions msg={message!} />}
						/>
					);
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
									{!app && (
										<AgentAvatar harness={name.split("@")[0]} size="xs" />
									)}
									<span className="ds-author-name" title={name}>
										{name}
									</span>
								</>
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
							{/* Kept for search and tests: "from codex@apparish". */}
							<span className="sr-only">from {name}</span>
							{text && <TextWithFiles text={text} event={m.ev} />}
							<EventMedia ev={m.ev} />
						</div>
						{app && (
							<BubbleState ev={m.ev} last={sentKey(m.ev) === lastSentId} />
						)}
						{m.ev.relatedChildKey && (
							<ChildLink childKey={m.ev.relatedChildKey} />
						)}
						<Actions msg={message!} />
					</div>
				);
			}
			case "system":
				return <SystemRow ev={m.ev} />;
			case "assistant": {
				// A new author line only when the previous message wasn't this agent's.
				const showAuthor = prev?.kind !== "assistant";
				return (
					<div
						ref={ref}
						className="assistant-msg ds-turn ds-turn--assistant"
						data-msg-id={m.id}
						// The events this turn shows (find in messages lands on them).
						data-ev-ids={m.parts.map((p) => p.key).join(" ")}
					>
						{showAuthor && (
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
		}
	},
	(a, b) =>
		a.finished === b.finished &&
		a.changes === b.changes &&
		(a.prev?.kind !== "assistant") === (b.prev?.kind !== "assistant") &&
		msgSame(a.m, b.m),
);

// ------------------------------------------------------------------ parts

function TurnParts({ parts, finished }: { parts: Item[]; finished: boolean }) {
	const { promptAt } = useContext(C);
	const rows: ReactNode[] = [];
	const routine = (p: Item) =>
		finished &&
		p.t === "tool" &&
		p.call &&
		applied(p.call, p.result) &&
		(!promptAt || p.call.tool?.callId !== promptAt.callId) &&
		!p.result?.tool?.detail?.spawnedChildKey &&
		!p.result?.images?.length &&
		!p.result?.documents?.length;
	for (let i = 0; i < parts.length; ) {
		const start = i;
		while (i < parts.length && routine(parts[i]!)) i++;
		if (i === start) i++;
		const cards = parts
			.slice(start, i)
			.map((p, n) => (
				<PartView key={p.key} part={p} next={parts[start + n + 1]} />
			));
		if (i - start < 3) rows.push(...cards);
		else {
			const last = parts[i - 1]!;
			const elapsed =
				(last.t === "tool" ? (last.result?.ts ?? tsOf(last) ?? 0) : 0) -
				(tsOf(parts[start]) ?? 0);
			rows.push(
				<details className="ds-work-group" key={parts[start]!.key}>
					<summary>
						{elapsed >= 1000 ? `Worked for ${duration(elapsed)} · ` : ""}
						{i - start} actions
					</summary>
					{cards}
				</details>,
			);
		}
	}
	return rows;
}

function tsOf(p: Item | undefined): number | undefined {
	if (!p) return undefined;
	if (p.t === "tool") return (p.call ?? p.result)?.ts;
	if (p.t === "task") return p.call.ts;
	if (p.t === "side") return undefined;
	return p.ev.ts;
}

function ChildLink({
	callId,
	childKey,
}: {
	callId?: string;
	childKey?: string;
}) {
	const group = useContext(SubagentColors);
	const { agent } = useContext(C);
	const root = group.agentId ?? agent?.id;
	return root && (callId || childKey) ? (
		<Suspense fallback={null}>
			<SubagentLink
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
	// The agent's own PRs (#1234) link to its repo; code stays as written.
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
	const { agent } = useContext(C);
	const live = useIsStreaming(part.ev.id);
	return (
		<ReasoningRow
			text={textOf(part.ev)}
			media={part.ev}
			live={live}
			harness={agent?.harness}
			hidden={part.ev.subtype === "hidden"}
			ms={end && end > part.ev.ts ? end - part.ev.ts : undefined}
		/>
	);
}

const PartView = memo(
	function PartView({ part, next }: { part: Item; next?: Item }) {
		const { variant, agent, promptAt } = useContext(C);
		switch (part.t) {
			case "msg":
				return <MsgPart part={part} />;
			case "thinking":
				return <ThinkingPart part={part} end={tsOf(next)} />;
			case "peer":
			case "system":
				return <SystemRow ev={part.ev} />;
			case "tool": {
				const card = (
					<ToolCard
						item={part}
						childLink={
							part.result &&
							!part.result.tool?.isError &&
							(part.result.tool?.detail?.spawnedChildKey ||
								(part.result.tool?.name ?? part.call?.tool?.name) ===
									"invoke_subagent") ? (
								<ChildLink
									childKey={part.result.tool?.detail?.spawnedChildKey}
									callId={part.call?.tool?.callId ?? part.result.tool?.callId}
								/>
							) : undefined
						}
						harness={agent?.harness}
						agentCwd={agent?.cwd}
						layout={variant === "desktop" ? "split" : "unified"}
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
				return (
					<SubagentCard
						title={
							describeCall(
								part.call.tool?.name ?? "Task",
								part.call.tool?.input,
							).target?.text || "Subagent"
						}
						mark={
							<SubagentDot
								name={taskName(part.call.tool?.input)}
								callId={part.call.tool?.callId ?? null}
							/>
						}
						steps={part.steps}
						callId={part.call.tool?.callId}
						tool={part.call.tool?.name}
						running={!part.result && !part.call.tool?.done}
						result={part.result?.text}
						failed={!!(part.result?.tool?.isError ?? part.call.tool?.isError)}
						link={
							<ChildLink
								callId={part.call.tool?.callId}
								childKey={part.result?.tool?.detail?.spawnedChildKey}
							/>
						}
					>
						{part.children.map((c, i) => (
							<PartView key={c.key} part={c} next={part.children[i + 1]} />
						))}
					</SubagentCard>
				);
			case "side":
				return (
					<SubagentCard title="Subagent" steps={part.steps}>
						{part.children.map((c, i) => (
							<PartView key={c.key} part={c} next={part.children[i + 1]} />
						))}
					</SubagentCard>
				);
		}
	},
	(a, b) => itemSame(a.part, b.part) && tsOf(a.next) === tsOf(b.next),
);

/** "Thought for 12 s", collapsed; "Thinking" with a shimmer while live. */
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
	/** The model keeps its reasoning private: a quiet row with nothing to open. */
	hidden?: boolean;
	/** Whose thinking: Claude Code saves it only with showThinkingSummaries. */
	harness?: string | null;
	defaultOpen?: boolean;
}) {
	const [why, setWhy] = useState(false);
	const noteId = useId();
	let label = "Thought";
	if (live) label = "Thinking";
	else if (ms && ms >= 1000) label = `Thought for ${duration(ms)}`;
	if (
		hidden ||
		(!text.trim() && !media?.images?.length && !media?.documents?.length)
	) {
		// Nothing to open: no chevron, no hover. An info button says why.
		const note =
			harness === "claude"
				? "Claude Code didn't save this thinking. Turn on showThinkingSummaries in Claude Code's settings to see it in Pulsar."
				: "The model keeps its reasoning private, so there is nothing to show.";
		return (
			<div className="ev thinking ds-reason is-hidden">
				<div className="ds-reason-head">
					<BrainIcon aria-hidden="true" className="ds-reason-icon" />
					<span className={live ? "ds-shimmer" : undefined}>{label}</span>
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
			className="ev thinking ds-reason"
			defaultOpen={defaultOpen}
		>
			<Collapsible.Trigger className="ds-reason-head">
				<BrainIcon aria-hidden="true" className="ds-reason-icon" />
				<span className={live ? "ds-shimmer" : undefined}>{label}</span>
				<ChevronRightIcon aria-hidden="true" className="ds-reason-chev" />
			</Collapsible.Trigger>
			<Collapsible.Content className="ds-reason-body">
				{text && <MessageResponse>{text}</MessageResponse>}
				{media && <EventMedia ev={media} />}
			</Collapsible.Content>
		</Collapsible.Root>
	);
}

/**
 * The name a Task/Agent call gives its subagent, as the daemon names the
 * row: a teammate's `name`, else what it was asked to do.
 */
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

/** A subagent's run, folded: its steps render as a nested thread. */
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
	/** The subagent's color dot (session/subagent-colors.tsx), before the title. */
	mark?: ReactNode;
	/** Opens the subagent's own page, when Pulsar found it. */
	link?: ReactNode;
	/** The harness's tool name (`Task`, `Agent`), for `data-tool`. */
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
			<Collapsible.Content className="pt-1 pr-2.5 pb-3 pl-[21px]">
				{link}
				<div className="flex flex-col gap-[var(--ds-space-2)] pl-3.5 border-l-[1.5px] border-[var(--ds-border)] text-[length:var(--ds-text-body)] [&_.ds-parts>.ds-tool+.ds-tool]:mt-0">
					{children}
				</div>
				{result && !background && (
					<div className="ds-task-result mt-2.5 px-3 py-2.5 rounded-[var(--ds-radius-md)] bg-[var(--ds-surface)] shadow-[inset_0_0_0_1px_var(--ds-border)] text-[length:var(--ds-text-body)]">
						<span className="block mb-0.5 text-[var(--ds-text-3)] text-[length:var(--ds-text-caption)] font-medium uppercase tracking-[0.04em]">
							Result
						</span>
						<MessageResponse>{result}</MessageResponse>
					</div>
				)}
			</Collapsible.Content>
		</Collapsible.Root>
	);
}

/** "Working" with three soft dots, under the last turn. */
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

// ------------------------------------------------------------------ images

const hasNotice = (
	ev: TranscriptEvent,
): ev is TranscriptEvent & { notice: NonNullable<TranscriptEvent["notice"]> } =>
	!!ev.notice;

/** Event text without the daemon's `[image]` placeholder when images are attached. */
function textOf(ev: TranscriptEvent): string {
	return ev.images?.length || ev.documents?.length
		? ev.text.replace(/\[(image|document)\]/g, "").trim()
		: ev.text;
}

/** An image in the conversation (kept for callers of the old name). */
export function TranscriptImage({
	image,
}: {
	image: NonNullable<TranscriptEvent["images"]>[number];
}) {
	return <ImageThumb image={image} />;
}

/** A user turn's body: a slash command, a `!` shell command, or Markdown. */
/** A message's text, and the files it names (`Attached:` lines) as chips. */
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

/**
 * A system event: a skipped-events gap, an interruption, a compaction (as
 * dividers), a finished background task (a notice), command output (a quiet
 * terminal), or plain text.
 */
export function SystemRow({ ev }: { ev: TranscriptEvent }) {
	if (ev.notice?.type === "background_job") {
		const title = visibleSystemTitle(ev);
		const label = (
			<>
				<BellIcon className="ds-notice-icon" aria-hidden="true" />
				{title}
			</>
		);
		return ev.text ? (
			<details className="ev ds-job-result" data-msg-id={ev.id}>
				<summary>
					{label}
					<ChevronRightIcon className="ds-job-chevron" aria-hidden="true" />
				</summary>
				<pre>{ev.text}</pre>
			</details>
		) : (
			<div className="ev ds-job-result" role="status" data-msg-id={ev.id}>
				{label}
			</div>
		);
	}
	if (hasNotice(ev)) return <NoticeCard ev={ev} />;
	if (ev.compactionSummary || ev.compactionError)
		return (
			<details className="ev ds-job-result" data-ev-id={ev.id}>
				<summary>
					<FoldVerticalIcon aria-hidden="true" />
					{visibleSystemTitle(ev) ?? ev.text}
					<ChevronRightIcon className="ds-job-chevron" aria-hidden="true" />
				</summary>
				<pre>
					{[ev.compactionSummary, ev.compactionError]
						.filter(Boolean)
						.join("\n\n")}
				</pre>
			</details>
		);
	if (isGap(ev))
		return (
			<div data-ev-id={ev.id} className="ev gap ds-divider" role="separator">
				<span>Some events were skipped</span>
			</div>
		);
	switch (ev.subtype) {
		case "interrupted":
			return (
				<div
					data-ev-id={ev.id}
					className="ev system ds-divider is-interrupted"
					role="separator"
				>
					<span>
						<CircleStopIcon aria-hidden="true" />
						{visibleSystemTitle(ev)}
					</span>
				</div>
			);
		case "compacted":
			return (
				<div
					data-ev-id={ev.id}
					className="ev system ds-divider is-compacted"
					role="separator"
				>
					<span>
						<FoldVerticalIcon aria-hidden="true" />
						{visibleSystemTitle(ev)}
					</span>
				</div>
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
