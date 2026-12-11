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

const errText = (e: unknown) =>
	e instanceof Error ? e.message : "Could not complete the request.";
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
	// A harness is out while a reached limit has not reset (on that machine, when known).
	const limited = (agent: (typeof targets)[number]) =>
		limits.some(
			(l) =>
				l.harness === agent.harness &&
				(!agent.machine || !l.machine || l.machine === agent.machine) &&
				l.reached &&
				(l.resetsAt === null || l.resetsAt > now),
		);
	// The source's own folder first, then a harness with no reached limit, then another harness.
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
		// A response from a page we left can arrive after we started a new handoff.
		if (readAttempt(attemptKey)?.id === id)
			sessionStorage.removeItem(attemptKey);
		setAttempt((current) => (current?.id === id ? null : current));
	}

	async function send(next: Attempt) {
		try {
			sessionStorage.setItem(attemptKey, JSON.stringify(next));
		} catch {
			setError(
				"Could not keep the send for recovery. Try again after freeing browser storage.",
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
					"The destination changed. Select an available session and review again.",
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
					`${errText(e)} If the send reached Pulsar, retrying this same request checks its receipt without sending it again.`,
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
			setError(errText(e));
		}
	}

	return (
		<div className="handoff grid grid-cols-[minmax(0,1fr)] gap-3 max-w-3xl p-4 [&_:is(textarea,select)]:text-inherit [&_:is(textarea,select)]:bg-card [&_:is(textarea,select)]:min-w-0 [&_:is(textarea,select)]:border [&_:is(textarea,select)]:border-input [&_:is(textarea,select)]:rounded-[var(--ds-radius-md,8px)] [&_:is(textarea,select)]:px-[0.65rem] [&_:is(textarea,select)]:py-2 [&_:is(textarea,select)]:font-inherit">
			{catchUpAt && (
				<button
					type="button"
					className="d-link"
					onClick={() =>
						history.state?.handoffFromReview
							? back()
							: navigate(reviewRoute(source.id, catchUpAt), { replace: true })
					}
				>
					Back to turn review
				</button>
			)}
			<p>
				<a href={hrefFor(conversation(source.id, event))}>
					Open source conversation
				</a>
			</p>
			{quoteId && !quote && !attempt && (
				<p role="status">The selected quote is unavailable in this tab.</p>
			)}
			<label htmlFor="handoff-text">Review and edit the handoff</label>
			<textarea
				id="handoff-text"
				rows={8}
				value={body}
				maxLength={16000}
				disabled={!!attempt || !!result}
				onChange={(e) => setBody(e.currentTarget.value)}
			/>
			<p className="handoff-hint">
				The next agent reads this agent's transcript and work with Pulsar's
				inspect_agent tool. Add a note for it at the end.
			</p>
			<div className="flex flex-wrap gap-x-4 gap-y-2">
				<button
					type="button"
					className="d-btn"
					disabled={!body.trim()}
					onClick={() =>
						void navigator.clipboard.writeText(body).then(
							() => showToast("Instructions copied"),
							() => setError("Could not copy. Select the text instead."),
						)
					}
				>
					Copy instructions
				</button>
			</div>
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
						<label>
							Find a destination
							<input
								type="search"
								value={query}
								disabled={!!attempt}
								onChange={(e) => setQuery(e.currentTarget.value)}
							/>
						</label>
					)}
					<label htmlFor="handoff-target">Existing destination</label>
					<select
						id="handoff-target"
						value={targetId}
						disabled={!!attempt}
						onChange={(e) => setTargetId(e.currentTarget.value)}
					>
						<option value="">Choose a session</option>
						{originalFirst.map((agent) => (
							<option key={agent.id} value={agent.id}>
								{agent.name} · {agent.harness} · {agent.machine || "local"}
								{sameWorkspace(source, agent) ? " · Original worktree" : ""}
								{limited(agent) ? " · Limit reached" : ""}
							</option>
						))}
					</select>
					{!query.trim() && list.hasNextPage && (
						<button
							type="button"
							className="d-btn"
							disabled={!!attempt || list.isFetchingNextPage}
							onClick={() => void list.fetchNextPage()}
						>
							Load more sessions
						</button>
					)}
					{target && (
						<p>Destination workspace: {target.cwd || "Unavailable"}</p>
					)}
					{sourceBusy && (
						<p role="status">
							{source.name} is still working in this folder. Both agents can
							change the same files.
						</p>
					)}
					{target && !target.registered && (
						<p role="status">
							This session may not have Pulsar's tools. It can run `pulsar
							inspect` in a shell instead.
						</p>
					)}
					<div className="flex flex-wrap gap-x-4 gap-y-2">
						<button
							type="button"
							className="d-btn primary"
							disabled={!body.trim() || working || !target || !!attempt}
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
							Send reviewed handoff
						</button>
						{can("launch") && (
							<button
								type="button"
								className="d-btn"
								disabled={!body.trim() || !!attempt}
								onClick={newAgent}
							>
								Choose a new agent
							</button>
						)}
						{attempt &&
							!working &&
							(expired ? (
								<div>
									<p role="status">
										The retry window ended. Check whether the handoff arrived
										before sending again.
									</p>
									<div className="flex flex-wrap gap-x-4 gap-y-2">
										<a href={hrefFor(conversation(attempt.target))}>
											Check destination conversation
										</a>
										<button
											type="button"
											className="d-btn"
											onClick={() => {
												clearAttempt(attempt.id);
												setError("");
											}}
										>
											I checked the destination. Unlock draft
										</button>
									</div>
								</div>
							) : (
								<button
									type="button"
									className="d-btn"
									onClick={() => {
										if (Date.now() >= attempt.at + attemptLimit)
											setExpiredId(attempt.id);
										else void send(attempt);
									}}
								>
									Retry same send
								</button>
							))}
					</div>
				</>
			)}
			{error && !expired && <p role="alert">{error}</p>}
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
		return (
			<p role="status">
				{(isChild ? child.isError : agent.isError) || !id
					? "Source conversation unavailable."
					: "Loading source conversation…"}
			</p>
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
		<section className="d-page">
			<h1>Hand off</h1>
			<HandoffReviewView {...props} />
		</section>
	);
}
