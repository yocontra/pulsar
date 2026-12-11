import { useQuery } from "@tanstack/react-query";
import { ArrowLeftIcon, CheckIcon } from "lucide-react";
import { useState } from "react";
import { request } from "../../api/client.ts";
import type { CatchUpItem, TranscriptEvent } from "../../api/types.ts";
import { canOpenChanges, useChangesPeek } from "../../changes/data.ts";
import { ReviewLines } from "../../changes/ReviewLines.tsx";
import { useAgent, useSubagent } from "../../data/hooks.ts";
import { queryClient } from "../../data/runtime.ts";
import { useChildMessageRoute } from "../../lib/child-message-route.ts";
import { addAgentDraftText } from "../../lib/composer-draft.ts";
import { navigate } from "../../lib/router.ts";
import { buildItems } from "../../session/items.ts";
import { TurnChanges } from "../../session/TurnChanges.tsx";
import type { TurnFile } from "../../session/turn-changes.ts";
import { turnChanges } from "../../session/turn-changes.ts";
import { openHandoff } from "../handoff/model.ts";
import { openResult, returnToQueue, saveRead } from "./navigation.ts";
import { TurnEvidence } from "./TurnEvidence.tsx";

/** Diff excerpts can contain several edits at different revisions of the same file. */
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
		<button type="button" className="d-btn sm" onClick={() => setOpen(true)}>
			Quote lines
		</button>
	);
}

function CurrentDiff({ id }: { id: string }) {
	const peek = useChangesPeek(id).data;
	return canOpenChanges(peek) ? (
		<button
			type="button"
			className="d-link"
			onClick={() => navigate({ view: "changes", id })}
		>
			Current workspace diff
		</button>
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
			await saveRead(item);
			await queryClient.invalidateQueries({ queryKey: ["catch-up"] });
			returnToQueue();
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
			<div className="px-[18px] py-4 mb-4 border border-[var(--d-line,var(--ds-border))] rounded-[14px] bg-[var(--d-raised,var(--ds-surface))] shadow-[var(--ds-shadow-xs)]">
				<div className="mb-2.5">
					<h2 className="mt-0 mb-0.5 text-[17px] font-[650]">{item.name}</h2>
					<p className="d-card-sub">
						{[item.project, item.machine].filter(Boolean).join(" · ")}
					</p>
				</div>
				<p className="m-0 whitespace-pre-wrap text-[14px] leading-[1.55] text-[var(--ds-text)]">
					{item.text}
				</p>
			</div>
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
						? "This turn has no recorded file diffs."
						: "The original turn is unavailable."}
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
			<div className="flex flex-wrap items-center gap-2 pt-3.5 mt-4 border-t border-[var(--d-line,var(--ds-border))]">
				<button
					type="button"
					className="d-btn"
					onClick={() => openResult(item, true)}
				>
					Open result
				</button>
				{recipient && (
					<button
						type="button"
						className="d-btn primary"
						onClick={() => followUp(recipient)}
					>
						Draft follow-up
					</button>
				)}
				<button
					type="button"
					className="d-btn ghost"
					disabled={marking}
					onClick={() => void markRead()}
				>
					<CheckIcon aria-hidden="true" />
					Mark read
				</button>
			</div>
			{error && (
				<p className="ds-banner error" role="alert">
					{error}
				</p>
			)}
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
		<section className="d-page max-w-[900px] px-9 pt-7 pb-14 min-w-0 [overflow-wrap:anywhere] in-[[data-platform=phone]]:px-4 in-[[data-platform=phone]]:pt-3.5 in-[[data-platform=phone]]:pb-10 in-[ion-content]:px-4 in-[ion-content]:pt-3.5 in-[ion-content]:pb-10 [&_.ds-turnchg]:max-w-full [&_.ds-turnchg]:my-3">
			<button
				type="button"
				className="d-btn sm ghost mb-3.5"
				onClick={returnToQueue}
			>
				<ArrowLeftIcon aria-hidden="true" />
				Back to Catch up
			</button>
			{showHeader && (
				<header className="d-page-head mb-5">
					<h1 className="d-title">Review turn</h1>
				</header>
			)}
			{query.isPending && (
				<p className="text-[var(--ds-text-3)] text-[13.5px]" role="status">
					Loading original turn…
				</p>
			)}
			{query.isError && (
				<div className="ds-banner error mb-4" role="alert">
					<span>
						Couldn’t load the original turn.{" "}
						<button
							type="button"
							className="link"
							onClick={() => void query.refetch()}
						>
							Retry
						</button>
					</span>
				</div>
			)}
			{query.data && <Review key={at} {...query.data} />}
		</section>
	);
}
