import { ChevronRightIcon } from "lucide-react";
import { type ReactNode, useEffect, useId, useRef } from "react";
import { ApiError } from "../api/client.ts";
import type { AgentRow, SubagentRow } from "../api/types.ts";
import { focusPrompt } from "../approval/focus.ts";
import { PromptInline } from "../approval/PromptInline.tsx";
import { Composer } from "../components/Composer.tsx";
import { kindWord, SubagentStateWord } from "../components/SubagentRows.tsx";
import { useNow } from "../data/clock.ts";
import { useApprovalItem, useSubagent, useTranscript } from "../data/index.ts";
import { AgentMark } from "../ds/index.ts";
import { agentColor } from "../lib/agent-color.ts";
import {
	setChildMessageRoute,
	useChildMessageRoute,
} from "../lib/child-message-route.ts";
import { age } from "../lib/format.ts";
import { Slot } from "../lib/registry.tsx";
import { navigate, route } from "../lib/router.ts";
import { can, findAgent } from "../lib/store.ts";
import { CommandDraft } from "./CommandDraft.ts";
import { ConversationView, TranscriptSkeleton } from "./ConversationView.tsx";
import { SubagentStop } from "./SubagentStop.tsx";
import { Transcript, type TranscriptProps } from "./Transcript.tsx";
import {
	ConversationLoadError,
	TranscriptMissingNotice,
} from "./TranscriptMissing.tsx";
import { useSessionNotice } from "./use-session-notice.ts";
import { useTranscriptWindow } from "./use-transcript-window.tsx";

/**
 * A subagent's page (`#/s/<id>`): a breadcrumb back to its parent agent,
 * its own transcript, live, and a composer that says plainly where a
 * message goes (into the subagent, or to the parent naming it). Desktop
 * main pane and the phone's pushed page share it; the phone draws its own
 * header (`bare`).
 */
export function SubagentView({
	id,
	mobile,
	bare,
	extra,
	messageActions,
}: {
	id: string;
	mobile: boolean;
	bare?: boolean;
	extra?: ReactNode;
	messageActions?: TranscriptProps["messageActions"];
}) {
	const noteId = useId();
	const q = useSubagent(id);
	const sub = q.data;
	const parentId = sub?.parentId ?? null;
	const {
		parent,
		parentError,
		canChoose: canChooseRoute,
		forward,
		viaParent,
		unavailable,
	} = useChildMessageRoute(sub);
	const parentName =
		parent?.name ?? (parentId ? findAgent(parentId)?.name : null) ?? "agent";
	// A finished subagent the daemon found no log for keeps none (a Codex
	// subagent with no rollout): final. A running one may still write it.
	const settled = sub?.hasTranscript === false && sub.state !== "running";
	useSessionNotice(id);
	const t = useTranscript(sub ? id : null, settled);
	const lastApprovalAgent = useRef<{ id: string; row: AgentRow } | null>(null);
	const item = useApprovalItem(id, (agentId) =>
		lastApprovalAgent.current?.id === agentId
			? lastApprovalAgent.current.row
			: null,
	);
	useEffect(() => {
		if (item?.approval)
			lastApprovalAgent.current = {
				id: item.approval.agentId,
				row: item.agent,
			};
	}, [item]);
	const pending = item?.approval?.state === "pending";
	useEffect(() => {
		const current = route.peek();
		if (pending && current.view === "approval" && current.id === id)
			focusPrompt(id, current);
	}, [id, pending]);
	const missing = t.missing && settled ? ("unsupported" as const) : t.missing;
	const { windowed, streaming, sectionRef, anchorNotice, earlier, pill } =
		useTranscriptWindow(id, t);
	const gone =
		q.error instanceof ApiError && q.error.code === "not_found" && !sub;
	const messaging = sub?.messaging;
	const directFinished = messaging?.mode === "direct" && sub?.state === "done";
	const workspace = sub?.cwd ? sub : parent;
	const variant = mobile ? "phone" : "desktop";

	return (
		<section
			ref={sectionRef}
			className={`session subagent${mobile ? " mobile" : ""}`}
			aria-label={`Subagent ${sub?.name ?? ""}`}
			data-subagent-page={id}
		>
			{!bare && (
				<SubagentHeader
					sub={sub}
					parentName={parentName}
					id={id}
					extra={extra}
				/>
			)}
			{bare && sub?.conversationTitle && (
				<p className="session-conversation-title">{sub.conversationTitle}</p>
			)}
			{anchorNotice}
			<ConversationView
				variant={variant}
				pill={pill}
				label={`Transcript of subagent ${sub?.name ?? ""}`}
			>
				{earlier}
				{gone && (
					<div className="ds-banner banner" role="status">
						This subagent is gone (its parent ended or its log was removed).
					</div>
				)}
				{q.error && !sub && !gone && (
					<ConversationLoadError
						error={q.error}
						fallback="Couldn't load this subagent"
						onRetry={() => void q.refetch()}
					/>
				)}
				{sub && t.error && !t.data && (
					<ConversationLoadError
						error={t.error}
						machine={parent?.machine}
						fallback="Couldn't load this transcript"
						onRetry={() => void t.refetch()}
					/>
				)}
				{(q.isPending || (sub && t.isPending)) && (
					<TranscriptSkeleton variant={variant} />
				)}
				{sub && !t.isPending && missing && t.events.length === 0 && (
					<TranscriptMissingNotice
						key={id}
						missing={missing}
						harness={sub.harness}
						subject="subagent"
						variant={variant}
						onRetry={() => void t.refetch()}
					/>
				)}
				<CommandDraft.Provider
					value={
						sub && messaging && !unavailable && can("send")
							? { id: sub.id, viaParent }
							: null
					}
				>
					<Transcript
						messageActions={messageActions}
						events={windowed}
						streamingIds={streaming}
						variant={variant}
						agent={
							sub
								? {
										name: sub.name,
										id: workspace?.id,
										cwd: workspace?.cwd,
										harness: sub.harness,
										// A running subagent's last turn has no change summary yet.
										state: sub.state === "running" ? "busy" : undefined,
									}
								: null
						}
						working={
							sub?.state === "running" && windowed.at(-1)?.role === "user"
						}
						// Its siblings' names here take their colors from the parent's list.
						subagent={
							sub && {
								...sub,
								rootSessionId: parent?.sessionId,
								rootName: parent?.name,
							}
						}
					/>
				</CommandDraft.Provider>
				{item?.approval && <PromptInline item={item} mobile={mobile} />}
			</ConversationView>
			{sub && messaging && (
				<p
					id={noteId}
					className="sub-note"
					data-messaging={viaParent ? "parent" : "direct"}
				>
					{canChooseRoute && (
						<select
							aria-label="Message route"
							value={forward ? "parent" : "direct"}
							onChange={(event) =>
								setChildMessageRoute(sub.id, event.target.value === "parent")
							}
						>
							<option value="direct">Send directly</option>
							<option value="parent">Send via parent</option>
						</select>
					)}
					{sub.archived
						? messaging.note
						: unavailable
							? parent
								? "Messaging is unavailable for this child."
								: parentError
									? "Could not load the parent session."
									: "Checking the parent’s availability…"
							: forward
								? `Delivery is confirmed when ${parentName} receives the forwarding request.`
								: directFinished
									? `${sub.name} has finished. This message goes to the parent agent, ${parentName}.`
									: messaging.note}
				</p>
			)}
			{sub && messaging && !unavailable && (
				<Composer
					key={`${sub.id}:${viaParent}`}
					target={{
						kind: "ids",
						ids: [sub.id],
						...(!viaParent && { workspaceAgent: sub.id }),
						...(viaParent &&
							sub.canForwardAttachments &&
							parent &&
							parent.status !== "gone" && {
								forwardAttachmentParent: sub.parentId,
							}),
						...(!viaParent &&
							sub.canCommands && {
								commandAgent: {
									id: sub.id,
									name: sub.name,
									harness: sub.harness,
									model: sub.model ?? null,
									controlsRevision: sub.controlsRevision,
									status:
										sub.state === "running"
											? "busy"
											: sub.state === "done"
												? "gone"
												: sub.state,
								},
							}),
						label: !viaParent ? sub.name : `${parentName}, for ${sub.name}`,
					}}
					viaParent={viaParent}
					busySteer={
						viaParent
							? parent?.status === "busy"
								? parent.capabilities?.steer
								: undefined
							: sub.state === "running"
								? sub.canSteer
								: undefined
					}
					showTo={!mobile}
					compact={mobile}
					describedBy={noteId}
					placeholder={
						!viaParent
							? `Message ${sub.name}…`
							: `Message ${parentName} about ${sub.name}…`
					}
				/>
			)}
		</section>
	);
}

/** Breadcrumb (parent › Subagents), name and live state, one meta line. */
function SubagentHeader({
	sub,
	parentName,
	id,
	extra,
}: {
	sub: SubagentRow | undefined;
	parentName: string;
	id: string;
	extra?: ReactNode;
}) {
	const now = useNow();
	return (
		<header className="flex flex-col gap-1 px-5 pt-3 pb-2.5 border-b border-[var(--d-line,var(--ds-border))] bg-background">
			<nav className="sub-crumbs" aria-label="Breadcrumb">
				<button
					type="button"
					disabled={!sub}
					onClick={() => sub && navigate({ view: "agent", id: sub.parentId })}
				>
					{parentName}
				</button>
				<ChevronRightIcon aria-hidden="true" />
				<span>Subagents</span>
			</nav>
			<div className="sub-title">
				<AgentMark color={sub ? agentColor(sub) : null} />
				<h1>{sub?.name ?? "Subagent"}</h1>
				{sub && <SubagentStateWord sub={sub} now={now} />}
				{sub && <Slot name="subagent.header" agent={sub} mobile={false} />}
				{extra}
				{sub?.canStop && <SubagentStop sub={sub} />}
			</div>
			{sub && (
				<div className="text-[12px] text-[var(--d-fg-3,var(--muted-foreground))]">
					{[
						sub.agentType,
						sub.model,
						kindWord(sub),
						`started ${age(sub.startedAt, now)} ago`,
						sub.conversationTitle,
						sub.description,
					]
						.filter(Boolean)
						.join(" · ")}
				</div>
			)}
			{!sub && <span className="sr-only">{id}</span>}
		</header>
	);
}

export default SubagentView;
