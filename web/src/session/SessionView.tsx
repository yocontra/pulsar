import { lazy, Suspense, useEffect, useMemo } from "react";
import type { AgentRow } from "../api/types.ts";
import { PromptInline, promptCallId } from "../approval/PromptInline.tsx";
import { Composer } from "../components/Composer.tsx";
import { useAgent, useLiveEvent, useTranscript } from "../data/index.ts";
import {
	conversation,
	handoffLinks,
	openHandoff,
} from "../features/handoff/model.ts";
import { Slot } from "../lib/registry.tsx";
import { hrefFor, navigate, route } from "../lib/router.ts";
import { observer } from "../lib/signals.ts";
import {
	approvalItem,
	can,
	findAgent,
	hello,
	rememberAgent,
	terminalItem,
} from "../lib/store.ts";
import { proveHuman, proven } from "../prove/state.ts";
import { CodexPlan, useCodexPlan } from "./CodexPlan.tsx";
import { CommandDraft } from "./CommandDraft.ts";
import { ConversationView, TranscriptSkeleton } from "./ConversationView.tsx";
import { Transcript, type TranscriptProps } from "./Transcript.tsx";
import {
	ConversationLoadError,
	TranscriptMissingNotice,
} from "./TranscriptMissing.tsx";
import { useSessionNotice } from "./use-session-notice.ts";
import { useTranscriptWindow } from "./use-transcript-window.tsx";

const TerminalCard = lazy(() => import("../approval/TerminalCard.tsx"));
const VoiceReplyControls = lazy(() =>
	import("../features/voice/voice.tsx").then((m) => ({
		default: m.VoiceReplyControls,
	})),
);

function SessionViewImpl({
	id,
	mobile,
	inline,
	messageActions,
}: {
	id: string;
	/**
	 * The platform shell draws the header and the approval surface itself
	 * (desktop: components/desktop/SessionDesktop.tsx; phone: mobile/AgentPage.tsx).
	 */
	mobile: boolean;
	/** Shown after the last turn (the desktop's approval notice). */
	inline?: React.ReactNode;
	/** Per-message actions (copy...); see Transcript's `messageActions`. */
	messageActions?: TranscriptProps["messageActions"];
}) {
	const hasSpeech =
		typeof window !== "undefined" && "speechSynthesis" in window;
	// The transcript lives in the query cache (data/hooks.ts useTranscript):
	// a revisit or a hover prefetch shows it at once, refetching behind it,
	// and an optimistic send lands in it.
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
	// Why there is no transcript, from the page (never from a cached row
	// alone). A fresh row whose harness keeps none settles it for a daemon
	// too old to say `missing: unsupported`.
	const missing =
		t.missing && row?.hasTranscript === false ? "unsupported" : t.missing;
	useEffect(() => {
		if (row) rememberAgent(row);
	}, [row]);
	const { windowed, streaming, sectionRef, anchorNotice, earlier, pill } =
		useTranscriptWindow(id, t);
	const att = approvalItem(id);
	// The prompt card: at the call that raised it, else after the last turn.
	const ap = att?.approval;
	const callId = useMemo(
		() => (ap ? promptCallId(windowed, ap) : null),
		[windowed, ap?.requestId],
	);
	const prompt =
		att && (ap || att.hitl) ? (
			<PromptInline item={att} mobile={mobile} />
		) : null;
	// A prompt only the terminal answers: read-only, after the last turn.
	const term = prompt ? undefined : terminalItem(id);
	const promptAt = useMemo(
		() => (callId && prompt ? { callId, node: prompt } : null),
		[callId, att, ap?.state, ap?.outcome, mobile],
	);
	const last = windowed[windowed.length - 1];
	const working = agent?.state === "busy" && last?.role === "user";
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
	const planAction = proposal ? (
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
		can("send") && agent?.hasTranscript && agent.sessionFrom !== "folder",
	);

	return (
		<section
			ref={sectionRef}
			className={`session${mobile ? " mobile" : ""}`}
			aria-label={`Session ${agent?.name ?? ""}`}
		>
			{(showTitle || showHandoff) && (
				<div className="session-top">
					{showTitle && (
						<p className="session-conversation-title">
							{agent!.conversationTitle}
						</p>
					)}
					{showHandoff && (
						<div className="flex flex-wrap items-center justify-end gap-x-4 gap-y-2 m-0 px-5 pt-1.5 text-xs text-muted-foreground">
							<button
								type="button"
								className="d-btn ghost sm h-6 px-2 text-xs border border-border rounded-full bg-card text-(--ds-text-2) hover:text-foreground hover:border-input hover:bg-accent"
								onClick={() => openHandoff(id)}
							>
								Hand off
							</button>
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
						</div>
					)}
				</div>
			)}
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
						className={mobile ? "m-btn" : "d-btn"}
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
			{agent && !agent.archived && (
				<Composer
					key={agent.id}
					target={{ kind: "agent", agent }}
					showTo={!mobile}
					compact={mobile}
					placeholder={mobile ? "Message" : `Message ${agent.name}…`}
					autofocus={!mobile}
					bubbleReceipts={agent.hasTranscript && available}
					header={
						hasSpeech ? (
							<Suspense
								fallback={
									<div
										style={{ height: mobile ? 40 : 34 }}
										aria-hidden="true"
									/>
								}
							>
								<VoiceReplyControls
									events={windowed}
									streamingIds={streaming}
									mobile={mobile}
									agentId={agent.id}
								/>
							</Suspense>
						) : undefined
					}
				/>
			)}
		</section>
	);
}

const ResumeSession = lazy(
	() => import("../features/launch/ResumeSession.tsx"),
);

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
						<ResumeSession agent={agent} mobile={mobile} />
					</Suspense>
				)}
			</div>
		</div>
	);
}

export default observer(SessionViewImpl);
