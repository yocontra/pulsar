import { lazy, Suspense, useEffect, useMemo, useState } from "react";
import { proveHuman, proven } from "../api/prove-state.ts";
import type { AgentRow } from "../api/types.ts";
import { PromptInline, promptCallId } from "../approval/PromptInline.tsx";
import { observer } from "../base/signals.ts";
import { Composer } from "../components/Composer.tsx";
import { useAgent, useLiveEvent, useTranscript } from "../data/index.ts";
import {
	DETAIL_LEVEL_META,
	type DetailLevel,
	detailLevel,
	setDetailLevel,
} from "../lib/preferences.ts";
import { Slot } from "../lib/registry.tsx";
import { hrefFor, navigate, route } from "../lib/router.ts";
import {
	approvalItem,
	can,
	findAgent,
	hello,
	offlineView,
	rememberAgent,
	terminalItem,
} from "../lib/store.ts";
import { CodexPlan, useCodexPlan } from "./CodexPlan.tsx";
import { CommandDraft } from "./CommandDraft.ts";
import { ConversationView, TranscriptSkeleton } from "./ConversationView.tsx";
import { conversation, handoffLinks, openHandoff } from "./handoff.ts";
import { Transcript, type TranscriptProps } from "./Transcript.tsx";
import {
	ConversationLoadError,
	TranscriptMissingNotice,
} from "./TranscriptMissing.tsx";
import { useSessionNotice } from "./use-session-notice.ts";
import { useTranscriptWindow } from "./use-transcript-window.tsx";

const TerminalCard = lazy(() => import("../approval/TerminalCard.tsx"));
const SessionInspector = lazy(() => import("./SessionInspector.tsx"));
const PresenceChip = lazy(() =>
	import("../features/sharing/Sharing.tsx").then((m) => ({
		default: m.PresenceChip,
	})),
);
const ChatBadge = lazy(() =>
	import("../features/composer/ChatMode.tsx").then((m) => ({
		default: m.ChatBadge,
	})),
);

function SessionViewImpl({
	id,
	mobile,
	inline,
	messageActions,
}: {
	id: string;
	mobile: boolean;
	inline?: React.ReactNode;
	messageActions?: TranscriptProps["messageActions"];
}) {
	const [inspectorOpen, setInspectorOpen] = useState(false);
	const activeDetail = detailLevel.value;
	const hasSpeech =
		typeof window !== "undefined" && "speechSynthesis" in window;
	const needsProof = hello.value?.sharedAccess && !proven.value;
	const row = useAgent(id).data;
	const agent: AgentRow | null = row ?? findAgent(id);
	useSessionNotice(id);
	useLiveEvent("sessionRekey", ({ from, to }) => {
		const selected = route.peek();
		if (id === from && selected.view === "agent" && selected.id === from)
			navigate({ ...selected, id: to }, { replace: true, animated: false });
	});
	const t = useTranscript(id);
	const events = t.events;
	const loading = t.isPending;
	const available = t.available && (agent?.hasTranscript ?? true);
	const missing =
		t.missing && row?.hasTranscript === false ? "unsupported" : t.missing;
	useEffect(() => {
		if (row) rememberAgent(row);
	}, [row]);
	const { windowed, streaming, sectionRef, anchorNotice, earlier, pill } =
		useTranscriptWindow(id, t);
	const offline = offlineView();
	const att = offline ? undefined : approvalItem(id);
	const ap = att?.approval;
	const callId = useMemo(
		() => (ap ? promptCallId(windowed, ap) : null),
		[windowed, ap?.requestId],
	);
	const prompt =
		att && (ap || att.hitl) ? (
			<PromptInline item={att} mobile={mobile} />
		) : null;
	const term = offline || prompt ? undefined : terminalItem(id);
	const promptAt = useMemo(
		() => (callId && prompt ? { callId, node: prompt } : null),
		[callId, att, ap?.state, ap?.outcome, mobile],
	);
	const last = windowed[windowed.length - 1];
	const working = !offline && agent?.state === "busy" && last?.role === "user";
	const newest = events.at(-1);
	const proposal = useCodexPlan(agent, newest?.id, ap?.state === "pending");
	const proposalEvent =
		proposal &&
		windowed.findLast(
			(event) =>
				event.role === "assistant" &&
				event.kind === "text" &&
				event.text.trim() === proposal.text.trim(),
		);
	const planAction =
		proposal && !offline ? (
			<CodexPlan
				key={proposal.id}
				agentId={id}
				plan={proposal}
				showProposal={!proposalEvent}
			/>
		) : null;
	const links = agent && can("send") ? handoffLinks() : [];
	const sourceLink = links.find((link) => link.destination === id);
	const showTitle = Boolean(
		agent?.conversationTitle && agent.conversationTitle !== agent.name,
	);
	const showHandoff = Boolean(
		can("send") &&
			agent?.hasTranscript &&
			agent.sessionFrom !== "folder" &&
			(!mobile ||
				agent.archived ||
				sourceLink ||
				links.some((link) => link.source === id)),
	);

	const section = (
		<section
			ref={sectionRef}
			className={`session${mobile ? " mobile" : " flex-1 min-w-0"}`}
			aria-label={`Session ${agent?.name ?? ""}`}
		>
			<div className="session-top">
				{showTitle && (
					<p className="session-conversation-title">
						{agent!.conversationTitle}
					</p>
				)}
				<div className="flex flex-wrap items-center justify-end gap-x-2 gap-y-1.5 m-0 px-5 pt-1.5 text-xs text-muted-foreground">
					{agent?.sharedRevision ? (
						<>
							<Suspense fallback={null}>
								<PresenceChip agentId={agent.id} />
							</Suspense>
							<Suspense fallback={null}>
								<ChatBadge />
							</Suspense>
						</>
					) : null}
					<div
						role="group"
						aria-label="Transcript detail level"
						className="inline-flex items-center rounded-full border border-border bg-card p-0.5"
					>
						{DETAIL_LEVEL_META.map((m) => (
							<button
								key={m.level}
								type="button"
								aria-pressed={activeDetail === m.level}
								title={`Detail ${m.level}: ${m.label} — ${m.description}`}
								className={`h-5 min-w-5 rounded-full px-1.5 text-[11px] font-medium transition-colors${
									activeDetail === m.level
										? " bg-accent text-foreground"
										: " text-(--ds-text-3) hover:text-foreground"
								}`}
								onClick={() => setDetailLevel(m.level as DetailLevel)}
							>
								{m.short}
							</button>
						))}
					</div>
					{agent && (
						<button
							type="button"
							aria-expanded={inspectorOpen}
							className={`ds-btn is-ghost is-sm h-6 min-h-6 px-2 text-xs border border-border rounded-full bg-card text-(--ds-text-2) hover:text-foreground hover:border-input hover:bg-accent${
								inspectorOpen ? " is-active" : ""
							}`}
							onClick={() => setInspectorOpen((v) => !v)}
						>
							Inspector
						</button>
					)}
					{showHandoff && (
						<>
							{(!mobile || agent?.archived) && (
								<button
									type="button"
									className="ds-btn is-ghost is-sm h-6 min-h-6 px-2 text-xs border border-border rounded-full bg-card text-(--ds-text-2) hover:text-foreground hover:border-input hover:bg-accent"
									onClick={() => openHandoff(id)}
								>
									Hand off
								</button>
							)}
							{sourceLink && (
								<a
									href={hrefFor(
										conversation(sourceLink.source, sourceLink.event),
									)}
								>
									Open handoff source
								</a>
							)}
							{links
								.filter((link) => link.source === id)
								.map((link) => (
									<a
										key={link.destination}
										href={hrefFor(conversation(link.destination))}
									>
										Open handoff destination
									</a>
								))}
						</>
					)}
				</div>
			</div>
			{anchorNotice}
			<ConversationView
				variant={mobile ? "phone" : "desktop"}
				label={`Conversation with ${agent?.name ?? "agent"}`}
				pill={pill}
			>
				{earlier}
				{loading && events.length === 0 && (
					<TranscriptSkeleton variant={mobile ? "phone" : "desktop"} />
				)}
				{needsProof && (
					<button
						type="button"
						className={mobile ? "m-btn" : "ds-btn"}
						onClick={() => void proveHuman("read")}
					>
						Verify to read conversation
					</button>
				)}
				{t.error && !needsProof && !t.data && (
					<ConversationLoadError
						error={t.error}
						machine={agent?.machine}
						offlineHint="Messages you send will wait and arrive when it’s back."
						fallback="Couldn't load this session"
						onRetry={() => void t.refetch()}
					/>
				)}
				{agent && missing && !loading && events.length === 0 && (
					<TranscriptMissingNotice
						key={id}
						missing={missing}
						harness={agent.harness}
						subject="agent"
						variant={mobile ? "phone" : "desktop"}
						onRetry={() => void t.refetch()}
					/>
				)}
				<CommandDraft.Provider
					value={
						agent && !agent.archived && can("send") ? { id: agent.id } : null
					}
				>
					<Transcript
						events={windowed}
						variant={mobile ? "phone" : "desktop"}
						agent={agent}
						streamingIds={streaming}
						working={working}
						messageActions={messageActions}
						promptAt={promptAt}
						detailLevel={activeDetail}
						proposalAt={
							proposalEvent
								? { eventId: proposalEvent.id, node: planAction }
								: null
						}
					/>
				</CommandDraft.Provider>
				{!proposalEvent && last === newest && planAction}
				{!promptAt && prompt}
				{term && (
					<Suspense fallback={null}>
						<TerminalCard item={term} mobile={mobile} />
					</Suspense>
				)}
				{inline}
			</ConversationView>
			{agent?.archived && (
				<ArchivedSession key={id} agent={agent} mobile={mobile} />
			)}
			{agent && (
				<Slot
					name="session.footer"
					agent={agent}
					mobile={mobile}
					archived={Boolean(agent.archived)}
				/>
			)}
			{agent && !agent.archived && (
				<Composer
					key={agent.id}
					target={{ kind: "agent", agent }}
					showTo={!mobile}
					compact={mobile}
					placeholder={
						mobile ? `Write to ${agent.name}` : `Message ${agent.name}…`
					}
					autofocus={!mobile}
					bubbleReceipts={agent.hasTranscript && available}
					header={
						hasSpeech ? (
							<Suspense fallback={null}>
								<Slot
									name="session.voice"
									events={events}
									streamingIds={streaming}
									agentId={agent.id}
									loaded={!loading}
								/>
							</Suspense>
						) : undefined
					}
				/>
			)}
		</section>
	);

	if (mobile) {
		return (
			<>
				{section}
				{agent && inspectorOpen && (
					<Suspense fallback={null}>
						<div className="fixed inset-y-0 right-0 z-40 flex">
							<SessionInspector
								agent={agent}
								events={events}
								open={inspectorOpen}
								onClose={() => setInspectorOpen(false)}
							/>
						</div>
					</Suspense>
				)}
			</>
		);
	}

	return (
		<div className="flex flex-1 min-h-0 min-w-0">
			{section}
			{agent && inspectorOpen && (
				<Suspense fallback={null}>
					<SessionInspector
						agent={agent}
						events={events}
						open={inspectorOpen}
						onClose={() => setInspectorOpen(false)}
					/>
				</Suspense>
			)}
		</div>
	);
}

function ArchivedSession({
	agent,
	mobile,
}: {
	agent: AgentRow;
	mobile: boolean;
}) {
	return (
		<div className="session-archive-bar">
			<div className="ds-banner" role="status">
				<span>Saved conversation · Session closed</span>
				<Slot name="session.archive" agent={agent} />
				{agent.openSessions?.map((open) => (
					<p key={open.id}>
						<a href={hrefFor({ view: "agent", id: open.id })}>
							Open {open.name}
						</a>
					</p>
				))}
				{agent.capabilities?.resume && (
					<Suspense fallback={null}>
						<Slot name="session.resume" agent={agent} mobile={mobile} />
					</Suspense>
				)}
			</div>
		</div>
	);
}

export default observer(SessionViewImpl);
