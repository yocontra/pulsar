import "./handoff.css";
import { CheckIcon, ChevronLeftIcon, PlusIcon } from "lucide-react";
import { useEffect, useState } from "react";
import { api, SendCancelled } from "../../api/client.ts";
import type { ReceiptState } from "../../api/types.ts";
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
} from "../../ds/index.ts";
import { RECEIPT_WORDS } from "../../lib/format.ts";
import type { PageProps } from "../../lib/registry.tsx";
import { back, hrefFor, navigate } from "../../lib/router.ts";
import { observer } from "../../lib/signals.ts";
import { approvalItem, can, showToast } from "../../lib/store.ts";
import { reviewRoute } from "../catch-up/navigation.ts";
import { newNonce } from "../launch/state.ts";
import { useLimits } from "../limits/model.ts";
import { handoffMessage } from "./message.ts";
import {
	conversation,
	type HandoffSource,
	handoffQuote,
	recordHandoff,
	sameWorkspace,
	saveHandoff,
} from "./model.ts";

type Attempt = { id: string; at: number; target: string; body: string };
type Result = {
	id: string;
	target: string;
	state?: ReceiptState;
	detail?: string | null;
};
const attemptLimit = 9 * 60_000;

function readAttempt(key: string): Attempt | null {
	try {
		return JSON.parse(sessionStorage.getItem(key) ?? "null") as Attempt | null;
	} catch {
		return null;
	}
}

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
	const [body, setBody] = useState(
		() => attempt?.body ?? handoffMessage(source, { quote, outstanding }),
	);
	const sourceBusy =
		source.state === "busy" && !!target && sameWorkspace(source, target);
	useEffect(() => {
		if (
			result &&
			receiptState &&
			!["failed", "refused", "nacked", "unknown"].includes(receiptState)
		)
			recordHandoff({
				source: source.id,
				event,
				destination: result.target,
			});
	}, [result, receiptState, source.id, event]);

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
				body,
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

	const locked = !!attempt;
	const why = result
		? ""
		: !body.trim()
			? "Write the handoff note to send."
			: !target && !locked
				? "Choose a destination to send."
				: "";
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
					<p role="status">The selected quote is unavailable in this tab.</p>
				)}
				<label htmlFor="handoff-text">Review and edit the handoff</label>
				<p className="handoff-hint">
					The next agent gets this note. It can read this conversation and its
					changes.
				</p>
				<textarea
					id="handoff-text"
					rows={8}
					value={body}
					maxLength={16000}
					disabled={locked || !!result}
					onChange={(e) => setBody(e.currentTarget.value)}
				/>
				<div className="handoff-row">
					<span className="handoff-count">
						{body.length.toLocaleString()} / 16,000
					</span>
					<button
						type="button"
						className="ds-btn"
						disabled={!body.trim()}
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
			</section>
			<section>
				<h2 id="handoff-dest">Destination</h2>
				{result ? (
					<div role="status">
						<p>
							{receiptState
								? RECEIPT_WORDS[receiptState]
								: "Handoff accepted by Pulsar"}
						</p>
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
									disabled={!body.trim() || locked}
									onClick={newAgent}
								>
									<PlusIcon
										className="handoff-option-icon"
										aria-hidden="true"
									/>
									<span className="handoff-option-text">
										<strong>New agent…</strong>
										<span>Start an agent and give it this handoff</span>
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
								!(query.trim() ? search.isError : list.isError) && (
									<p className="handoff-list-note">
										{(query.trim() ? search.isLoading : list.isLoading)
											? "Loading agents…"
											: query.trim()
												? "No agent matches the search."
												: "No other agent can take this work."}
									</p>
								)}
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
							<p role="status">
								{source.name} is still working here and may edit the same files.
							</p>
						)}
						{target && !target.registered && (
							<p role="status">
								This agent has no Pulsar tools. It can run{" "}
								<code>pulsar inspect</code> in a shell.
							</p>
						)}
					</>
				)}
				{error && !expired && (
					<p role="alert" className="handoff-error">
						{error}
					</p>
				)}
			</section>
			{!result && (
				<div className="handoff-actions">
					{attempt && !working ? (
						expired ? (
							<>
								<p role="status">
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
									disabled={!body.trim() || working || !target || locked}
									onClick={() =>
										target &&
										void send({
											id: newNonce(),
											target: target.id,
											at: Date.now(),
											body,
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
