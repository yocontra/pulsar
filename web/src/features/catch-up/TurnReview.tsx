import { useQuery } from "@tanstack/react-query";
import { CheckIcon } from "lucide-react";
import { useState } from "react";
import { request } from "../../api/client.ts";
import type { CatchUpItem, TranscriptEvent } from "../../api/types.ts";
import { canOpenChanges, useChangesPeek } from "../../changes/data.ts";
import { ReviewLines } from "../../changes/ReviewLines.tsx";
import { Btn } from "../../components/ui/kit.tsx";
import { useChildMessageRoute } from "../../data/child-message-route.ts";
import { useAgent, useSubagent } from "../../data/hooks.ts";
import { queryClient } from "../../data/runtime.ts";
import { ErrorState, LoadingRows, PageHeader } from "../../ds/index.ts";
import { addAgentDraftText } from "../../lib/composer-draft.ts";
import { navigate } from "../../lib/router.ts";
import { openHandoff } from "../../session/handoff.ts";
import { buildItems } from "../../session/items.ts";
import { TurnChanges } from "../../session/TurnChanges.tsx";
import type { TurnFile } from "../../session/turn-changes.ts";
import { turnChanges } from "../../session/turn-changes.ts";
import { CATCHUP_PAGE } from "./CatchUp.tsx";
import { openResult, returnToQueue, saveRead } from "./navigation.ts";
import { readDone } from "./read.ts";
import { TurnEvidence } from "./TurnEvidence.tsx";

function QuoteEdit({ file, item }: { file: TurnFile; item: CatchUpItem }) {
	const [open, setOpen] = useState(false);
	if (!file.items.some((row) => "sign" in row)) return null;
	const lines = file.items.flatMap((row) =>
		"sign" in row ? [row.sign + row.text] : "hunk" in row ? [row.hunk] : [],
	);
	return open ? (
		<ReviewLines
			agentId={item.id}
			path={file.path}
			source="recorded turn diff"
			excerpt="diff"
			at={1}
			lines={lines}
			onClose={() => setOpen(false)}
			onHandoff={(quote) =>
				openHandoff(item.id, item.event, { quote, catchUpAt: String(item.at) })
			}
		/>
	) : (
		<Btn cls="ds-btn is-sm" onClick={() => setOpen(true)}>
			Quote lines
		</Btn>
	);
}

function CurrentDiff({ id }: { id: string }) {
	const peek = useChangesPeek(id).data;
	return canOpenChanges(peek) ? (
		<Btn cls="d-link" onClick={() => navigate({ view: "changes", id })}>
			Current workspace diff
		</Btn>
	) : null;
}
function Review({
	item,
	events,
}: {
	item: CatchUpItem;
	events: TranscriptEvent[] | null;
}) {
	const isChild = item.id.includes("/sub:");
	const child = useSubagent(isChild ? item.id : null).data;
	const agent = useAgent(isChild ? null : item.id).data;
	const delivery = useChildMessageRoute(child);
	const recipient = isChild
		? child && !delivery.unavailable
			? child.id
			: null
		: agent && !agent.archived && agent.status !== "gone"
			? agent.id
			: null;
	const cwd = agent?.cwd ?? child?.cwd ?? null;
	const changes = events && turnChanges(buildItems(events), cwd);
	const patches =
		changes?.files.filter((file) => file.items.some((row) => "sign" in row)) ??
		[];
	const [error, setError] = useState<string>();
	const [marking, setMarking] = useState(false);

	async function markRead() {
		setMarking(true);
		setError(undefined);
		try {
			const done = await saveRead(item);
			await queryClient.invalidateQueries({ queryKey: ["catch-up"] });
			returnToQueue();
			readDone([done]);
		} catch {
			setError("Couldn’t save your read position.");
		} finally {
			setMarking(false);
		}
	}

	function followUp(id: string) {
		const excerpt = item.text
			.split("\n")
			.map((line) => `> ${line}`)
			.join("\n");
		const failure = addAgentDraftText(
			id,
			`Following up on this result:\n\n${excerpt}\n\n`,
			isChild && delivery.viaParent,
		);
		if (failure) {
			setError(failure);
			return;
		}
		navigate({ view: isChild ? "subagent" : "agent", id }, { replace: true });
	}

	return (
		<>
			<div className="cu-review">
				<h2>{item.name}</h2>
				<p className="d-card-sub mb-2.5">
					{[item.project, item.machine].filter(Boolean).join(" · ")}
				</p>
				<p className="cu-review-text">{item.text}</p>
			</div>
			<div className="cu-actions">
				{recipient && (
					<Btn cls="ds-btn is-primary" onClick={() => followUp(recipient)}>
						Draft follow-up
					</Btn>
				)}
				<Btn cls="ds-btn" onClick={() => openResult(item, true)}>
					Open conversation
				</Btn>
				<Btn cls="ds-btn" disabled={marking} onClick={() => void markRead()}>
					<CheckIcon aria-hidden="true" />
					Mark read
				</Btn>
			</div>
			{error && (
				<p className="ds-alert mb-4" role="alert">
					{error}
				</p>
			)}
			{changes && patches.length ? (
				<TurnChanges
					changes={{ ...changes, files: patches }}
					layout="unified"
					initiallyOpen
					fileActions={(file) => <QuoteEdit file={file} item={item} />}
				/>
			) : (
				<p className="d-card-sub my-3">
					{events
						? "This update has no recorded file diffs."
						: "The original conversation is unavailable."}
				</p>
			)}
			{events && (
				<TurnEvidence
					id={item.id}
					cwd={cwd}
					events={events}
					patches={patches}
				/>
			)}
			{agent && !isChild && <CurrentDiff id={agent.id} />}
		</>
	);
}

export function TurnReview({
	id,
	at,
	showHeader = false,
}: {
	id: string;
	at: string;
	showHeader?: boolean;
}) {
	const query = useQuery(
		{
			queryKey: ["catch-up-turn", id, at],
			queryFn: ({ signal }) =>
				request<{ item: CatchUpItem; events: TranscriptEvent[] | null }>(
					`/catch-up/turn?${new URLSearchParams({ id, at })}`,
					{ signal },
				),
		},
		queryClient,
	);
	return (
		<>
			{showHeader && (
				<PageHeader
					title="Review update"
					onBack={returnToQueue}
					backLabel="Back to Inbox"
				/>
			)}
			<section className={CATCHUP_PAGE}>
				{query.isPending && <LoadingRows rows={4} label="Loading update" />}
				{query.isError && (
					<ErrorState
						what="load this update"
						error={query.error}
						onRetry={() => query.refetch()}
					/>
				)}
				{query.data && <Review key={at} {...query.data} />}
			</section>
		</>
	);
}
