import "./handoff.css";
import {
	CheckIcon,
	ChevronLeftIcon,
	ChevronRightIcon,
	PlusIcon,
} from "lucide-react";
import { useEffect, useId, useState } from "react";
import { canConvert } from "../../../../src/convert/harnesses.ts";
import { api, SendCancelled } from "../../api/client.ts";
import type { ReceiptState } from "../../api/types.ts";
import { observer } from "../../base/signals.ts";
import { readJsonStorage, sessionStore } from "../../base/storage.ts";
import {
	useAgent,
	useAgents,
	useReceipts,
	useSearch,
	useSubagent,
} from "../../data/hooks.ts";
import {
	AgentAvatar,
	apiErrorText,
	DisabledReason,
	EmptyState,
	ErrorState,
	harnessName,
	LoadingRows,
	PageHeader,
	StatusBadge,
} from "../../ds/index.ts";
import { RECEIPT_WORDS } from "../../lib/format.ts";
import type { PageProps } from "../../lib/registry.tsx";
import { back, hrefFor, navigate } from "../../lib/router.ts";
import { approvalItem, can, showToast } from "../../lib/store.ts";
import {
	conversation,
	type HandoffSource,
	handoffQuote,
	sameWorkspace,
	saveHandoff,
} from "../../session/handoff.ts";
import { BUCKET_TONE, bucketOf } from "../broadcast-results/summary.ts";
import { reviewRoute } from "../catch-up/navigation.ts";
import { newNonce } from "../launch/state.ts";
import { useLimits } from "../limits/model.ts";
import { handoffBody, handoffParts, noteOf } from "./message.ts";

type Attempt = {
	id: string;
	at: number;
	target: string;
	body: string;
	note?: string;
};
// The server's limit for one message.
const BODY_LIMIT = 16000;
type Result = {
	id: string;
	target: string;
	state?: ReceiptState;
	detail?: string | null;
};
const attemptLimit = 9 * 60_000;

const readAttempt = (key: string) =>
	readJsonStorage<Attempt | null>(key, null, sessionStore());

function HandoffReview({
	source,
	event,
	quoteId,
	catchUpAt,
}: {
	source: HandoffSource;
	event?: string;
	quoteId?: string;
	catchUpAt?: string;
}) {
	const [query, setQuery] = useState("");
	const search = useSearch(can("search") ? query : "");
	const list = useAgents({ selector: "*" });
	const targets = (
		query.trim() ? (search.data?.agents ?? []) : list.items
	).filter(
		(agent) =>
			agent.id !== source.id &&
			!agent.archived &&
			agent.status !== "gone" &&
			agent.sessionFrom !== "folder",
	);
	const limits = useLimits().data?.limits ?? [];
	const now = Date.now();
	const limited = (agent: (typeof targets)[number]) =>
		limits.some(
			(l) =>
				l.harness === agent.harness &&
				(!agent.machine || !l.machine || l.machine === agent.machine) &&
				l.reached &&
				(l.resetsAt === null || l.resetsAt > now),
		);
	const rank = (agent: (typeof targets)[number]) =>
		Number(sameWorkspace(source, agent)) * 4 +
		Number(!limited(agent)) * 2 +
		Number(agent.harness !== source.harness);
	const originalFirst = [...targets].sort((a, b) => rank(b) - rank(a));
	const attemptKey = `pulsar:handoff-attempt:${JSON.stringify(quoteId ? [source.id, event, quoteId] : [source.id, event])}`;
	const quote = handoffQuote(quoteId);
	const [attempt, setAttempt] = useState(() => readAttempt(attemptKey));
	const [expiredId, setExpiredId] = useState<string | null>(null);
	const expired =
		!!attempt &&
		(expiredId === attempt.id || Date.now() >= attempt.at + attemptLimit);
	useEffect(() => {
		if (!attempt || expired) return;
		const timer = setTimeout(
			() => setExpiredId(attempt.id),
			attempt.at + attemptLimit - Date.now(),
		);
		return () => clearTimeout(timer);
	}, [attempt, expired]);
	const [targetId, setTargetId] = useState(attempt?.target ?? "");
	const target = targets.find((item) => item.id === targetId);
	const [error, setError] = useState("");
	const [working, setWorking] = useState(false);
	const [result, setResult] = useState<Result | null>(null);
	const liveReceipt = useReceipts(result?.id ?? null).data?.items[0];
	const receiptState = liveReceipt?.state ?? result?.state;
	const receiptDetail = liveReceipt?.detail ?? result?.detail;
	const pending = approvalItem(source.id);
	const prompt =
		pending?.approval?.state === "pending"
			? pending.approval.prompt
			: undefined;
	const outstanding =
		prompt?.kind === "question"
			? prompt.questions.map((question) => question.question).join("\n")
			: ((pending?.approval?.state === "pending"
					? pending?.title
					: undefined) ??
				source.needsYou?.detail ??
				undefined);
	// Made once: later changes of the source must not rewrite a reviewed text.
	const [parts] = useState(() => handoffParts(source, { quote, outstanding }));
	const { technical } = parts;
	const [note, setNote] = useState(() =>
		attempt ? (attempt.note ?? noteOf(attempt.body, technical)) : parts.note,
	);
	const body = handoffBody(technical, note);
	const [showTechnical, setShowTechnical] = useState(false);
	const technicalId = useId();
	const sourceBusy =
		source.state === "busy" && !!target && sameWorkspace(source, target);
	function clearAttempt(id: string) {
		if (readAttempt(attemptKey)?.id === id)
			sessionStorage.removeItem(attemptKey);
		setAttempt((current) => (current?.id === id ? null : current));
	}

	async function send(next: Attempt) {
		try {
			sessionStorage.setItem(attemptKey, JSON.stringify(next));
		} catch {
			setError(
				"Free browser storage, then try again, so Pulsar can recover the handoff.",
			);
			return;
		}
		setAttempt(next);
		setWorking(true);
		setError("");
		try {
			const response = await api.send({
				ids: [next.target],
				body: next.body,
				priority: "normal",
				clientId: next.id,
			});
			if (
				!response.messageId ||
				response.total !== 1 ||
				response.drift ||
				response.reconfirm
			) {
				clearAttempt(next.id);
				setError(
					"That agent is not available now. Choose a destination again.",
				);
				return;
			}
			const id = response.messageId;
			const found = await api.receipts(id).then(
				(page) => page.items[0],
				() => undefined,
			);
			setResult({
				id,
				target: next.target,
				state: found?.state,
				detail: found?.detail,
			});
			clearAttempt(next.id);
		} catch (e) {
			if (e instanceof SendCancelled) clearAttempt(next.id);
			else
				setError(
					`${apiErrorText(e, "send the handoff")} "Send again" does not send it twice.`,
				);
		} finally {
			setWorking(false);
		}
	}

	function newAgent() {
		try {
			const handoff = newNonce();
			saveHandoff(handoff, {
				source: source.id,
				event,
				technical,
				note,
				sourceHarness: source.harness,
				sourceMachine: source.machineId,
				sourceCwd: source.cwd,
			});
			navigate({
				view: "page",
				name: "new",
				params: {
					handoff,
					...(source.machine ? { machine: source.machine } : {}),
					...(source.cwd ? { cwd: source.cwd } : {}),
				},
			});
		} catch (e) {
			setError(apiErrorText(e, "open New agent"));
		}
	}

	const convertible =
		canConvert(source.harness) && !source.id.includes("/sub:");
	const locked = !!attempt;
	const why =
		!result && !target && !locked ? "Choose a destination to send." : "";
	const tags = (agent: (typeof targets)[number]) =>
		[
			sameWorkspace(source, agent) && "Original worktree",
			limited(agent) && "Limit reached",
		].filter(Boolean) as string[];

	return (
		<div className="handoff">
			{catchUpAt && (
				<button
					type="button"
					className="ds-btn handoff-back"
					onClick={() =>
						history.state?.handoffFromReview
							? back()
							: navigate(reviewRoute(source.id, catchUpAt), { replace: true })
					}
				>
					<ChevronLeftIcon aria-hidden="true" />
					Back to turn review
				</button>
			)}
			<header className="handoff-source">
				<AgentAvatar harness={source.harness} size="md" />
				<div className="handoff-source-text">
					<span className="handoff-source-label">From</span>
					<strong>{source.name}</strong>
					<span>
						{harnessName(source.harness)}
						{source.machine ? ` on ${source.machine}` : ""}
					</span>
				</div>
				<a href={hrefFor(conversation(source.id, event))}>
					Open source conversation
				</a>
			</header>
			<section>
				{quoteId && !quote && !attempt && (
					<p className="ds-banner" role="status">
						The selected quote is unavailable in this tab.
					</p>
				)}
				<label htmlFor="handoff-text">Review and edit the handoff</label>
				<p className="handoff-hint" id="handoff-hint">
					{convertible
						? "A new agent continues the full conversation. An agent that already runs gets a link to it, its changes and this note."
						: "The next agent gets a link to this conversation, its changes and this note."}
				</p>
				<textarea
					id="handoff-text"
					aria-describedby="handoff-hint"
					rows={8}
					value={note}
					placeholder="Add a note for the next agent (optional)"
					maxLength={Math.max(0, BODY_LIMIT - technical.length - 2)}
					disabled={locked || !!result}
					onChange={(e) => setNote(e.currentTarget.value)}
				/>
				<div className="handoff-row">
					<span className="handoff-count">
						{body.length.toLocaleString()} / {BODY_LIMIT.toLocaleString()}
					</span>
					<button
						type="button"
						className="ds-btn"
						onClick={() =>
							void navigator.clipboard.writeText(body).then(
								() => showToast("Instructions copied"),
								() => setError("Select the text to copy it manually."),
							)
						}
					>
						Copy instructions
					</button>
				</div>
				<div className="handoff-technical">
					<button
						type="button"
						className="handoff-technical-toggle"
						aria-expanded={showTechnical}
						aria-controls={technicalId}
						onClick={() => setShowTechnical(!showTechnical)}
					>
						<ChevronRightIcon aria-hidden="true" />
						Technical instructions
					</button>
					{showTechnical && (
						<p id={technicalId} className="handoff-technical-text">
							{technical}
						</p>
					)}
				</div>
			</section>
			<section>
				<h2 id="handoff-dest">Destination</h2>
				{result ? (
					<div className="ds-banner handoff-result" role="status">
						<StatusBadge
							state={
								receiptState ? BUCKET_TONE[bucketOf(receiptState)] : "idle"
							}
						>
							{receiptState ? RECEIPT_WORDS[receiptState] : "Handoff sent"}
						</StatusBadge>
						{receiptDetail && <p>{receiptDetail}</p>}
						<a href={hrefFor(conversation(result.target))}>
							Open destination conversation
						</a>
					</div>
				) : (
					<>
						{can("search") && (
							<input
								type="search"
								className="handoff-search"
								aria-label="Search agents"
								placeholder="Search agents"
								value={query}
								disabled={locked}
								onChange={(e) => setQuery(e.currentTarget.value)}
							/>
						)}
						<div
							className="handoff-list"
							role="radiogroup"
							aria-labelledby="handoff-dest"
						>
							{can("launch") && (
								<button
									type="button"
									className="handoff-option"
									disabled={locked}
									onClick={newAgent}
								>
									<PlusIcon
										className="handoff-option-icon"
										aria-hidden="true"
									/>
									<span className="handoff-option-text">
										<strong>New agent…</strong>
										<span>
											{convertible
												? "Continues the full conversation in Claude Code, Codex, pi or OMP"
												: "Start an agent and give it this handoff"}
										</span>
									</span>
								</button>
							)}
							{originalFirst.map((agent) => (
								<button
									key={agent.id}
									type="button"
									role="radio"
									aria-checked={agent.id === targetId}
									className="handoff-option"
									data-id={agent.id}
									disabled={locked}
									onClick={() => setTargetId(agent.id)}
								>
									<AgentAvatar harness={agent.harness} size="sm" />
									<span className="handoff-option-text">
										<strong>{agent.name}</strong>
										<span>
											{harnessName(agent.harness)} on{" "}
											{agent.machine || "this Mac"}
											{tags(agent).map((tag) => ` · ${tag}`)}
										</span>
									</span>
									{agent.id === targetId && (
										<CheckIcon
											className="handoff-option-check"
											aria-hidden="true"
										/>
									)}
								</button>
							))}
							{!originalFirst.length &&
								(query.trim() ? search.isError : list.isError) && (
									<ErrorState
										inline
										what={query.trim() ? "search agents" : "load agents"}
										onRetry={() =>
											query.trim() ? search.refetch() : list.refetch()
										}
									/>
								)}
							{!originalFirst.length &&
								!(query.trim() ? search.isError : list.isError) &&
								((query.trim() ? search.isLoading : list.isLoading) ? (
									<LoadingRows rows={3} avatar label="Loading agents" />
								) : (
									<p className="handoff-list-note">
										{query.trim()
											? "No agent matches the search."
											: "No other agent can take this work."}
									</p>
								))}
							{!query.trim() && list.hasNextPage && (
								<button
									type="button"
									className="handoff-option is-more"
									disabled={locked || list.isFetchingNextPage}
									onClick={() => void list.fetchNextPage()}
								>
									{list.isFetchingNextPage ? "Loading…" : "Show more agents"}
								</button>
							)}
						</div>
						{target && (
							<p>
								Works in{" "}
								<code className="handoff-path">
									{target.cwd || "an unknown folder"}
								</code>
							</p>
						)}
						{sourceBusy && (
							<p className="ds-banner" role="status">
								{source.name} is still working here and may edit the same files.
							</p>
						)}
						{target && !target.registered && (
							<p className="ds-banner" role="status">
								This agent has no Pulsar tools. It can run{" "}
								<code>pulsar inspect</code> in a shell.
							</p>
						)}
					</>
				)}
				{error && !expired && (
					<p role="alert" className="ds-alert">
						{error}
					</p>
				)}
			</section>
			{!result && (
				<div className="handoff-actions">
					{attempt && !working ? (
						expired ? (
							<>
								<p className="ds-banner" role="status">
									Check whether the handoff arrived before you send it again.
								</p>
								<a href={hrefFor(conversation(attempt.target))}>
									Check destination conversation
								</a>
								<button
									type="button"
									className="ds-btn"
									onClick={() => {
										clearAttempt(attempt.id);
										setError("");
									}}
								>
									Edit and resend
								</button>
							</>
						) : (
							<button
								type="button"
								className="ds-btn is-primary"
								onClick={() => {
									if (Date.now() >= attempt.at + attemptLimit)
										setExpiredId(attempt.id);
									else void send(attempt);
								}}
							>
								Send again
							</button>
						)
					) : (
						<DisabledReason reason={why} className="handoff-send">
							{(describedBy) => (
								<button
									type="button"
									className="ds-btn is-primary"
									aria-describedby={describedBy}
									disabled={working || !target || locked}
									onClick={() =>
										target &&
										void send({
											id: newNonce(),
											target: target.id,
											at: Date.now(),
											body,
											note,
										})
									}
								>
									{working ? "Sending…" : "Send handoff"}
								</button>
							)}
						</DisabledReason>
					)}
				</div>
			)}
		</div>
	);
}

export const HandoffReviewView = observer(({ params }: PageProps) => {
	const id = params.source || null;
	const isChild = id?.includes("/sub:");
	const child = useSubagent(isChild ? id : null);
	const agent = useAgent(isChild ? (child.data?.parentId ?? null) : id);
	const source: HandoffSource | undefined = isChild
		? child.data && (agent.data || agent.isError)
			? {
					id: child.data.id,
					name: child.data.name,
					harness: child.data.harness,
					machine: agent.data?.machine,
					machineId: agent.data?.machineId ?? "",
					cwd: child.data.cwd ?? null,
					needsYou: null,
				}
			: undefined
		: agent.data;
	if (!source)
		return (isChild ? child.isError : agent.isError) || !id ? (
			<EmptyState
				text="This conversation is not available any more."
				action={{ label: "Back to Agents", href: "#/" }}
			/>
		) : (
			<LoadingRows rows={3} avatar label="Loading source conversation" />
		);
	return (
		<HandoffReview
			key={JSON.stringify([source.id, params.event, params.quote])}
			source={source}
			event={params.event}
			quoteId={params.quote}
			catchUpAt={params.catchUpAt}
		/>
	);
});

export default function HandoffDesktop(props: PageProps) {
	return (
		<section className="d-page handoff-page">
			<PageHeader title="Hand off" onBack={() => back()} />
			<HandoffReviewView {...props} />
		</section>
	);
}
