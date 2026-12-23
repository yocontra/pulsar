import { useQuery } from "@tanstack/react-query";
import { LoaderCircleIcon } from "lucide-react";
import { useEffect, useRef, useState } from "react";
import { defs } from "../../data/queries.ts";
import { queryClient } from "../../data/runtime.ts";
import { AgentAvatar, LoadingRows, plural, timeText } from "../../ds/index.ts";
import { navigate } from "../../lib/router.ts";
import { GroupedList, ListItem } from "../../mobile/ui/GroupedList.tsx";
import {
	type MessageHit,
	type MessageSearchResponse,
	savedSessions,
	searchable,
	searchMessages,
} from "./api.ts";
import { Snippet } from "./Snippet.tsx";
import { type SavedScope, savedScopes } from "./scopes.ts";
import { openHit } from "./state.ts";
import "./search.css";

export type Result =
	| { kind: "idle" }
	| { kind: "loading" }
	| { kind: "error"; retry: () => void }
	| {
			kind: "done";
			res: MessageSearchResponse;
			retry: () => void;
			more: () => void;
			loadingMore: boolean;
			continuationFailed: boolean;
	  };

export function useMessageSearch(
	q: string,
	off: boolean,
	saved = false,
): Result {
	const [request, setRequest] = useState(0);
	const retry = () => setRequest((n) => n + 1);
	const [result, setResult] = useState<{
		q: string;
		request: number;
		res?: MessageSearchResponse;
	}>();
	const continuation = useRef<AbortController | null>(null);
	const [loadingMore, setLoadingMore] = useState(false);
	const [continuationFailed, setContinuationFailed] = useState(false);
	useEffect(() => {
		setLoadingMore(false);
		setContinuationFailed(false);
		return () => {
			continuation.current?.abort();
			continuation.current = null;
		};
	}, [q, off, request, saved]);
	const more = () => {
		if (!saved || !result?.res?.nextCursor || continuation.current) return;
		const previous = result.res;
		const ctrl = new AbortController();
		continuation.current = ctrl;
		setLoadingMore(true);
		setContinuationFailed(false);
		void searchMessages(q, {
			signal: ctrl.signal,
			saved,
			cursor: previous.nextCursor,
		})
			.then((page) => {
				if (ctrl.signal.aborted) return;
				const hits = new Map(
					previous.hits.map((hit) => [
						JSON.stringify([hit.agentId, hit.eventId]),
						hit,
					]),
				);
				for (const hit of page.hits)
					hits.set(JSON.stringify([hit.agentId, hit.eventId]), hit);
				const agents = new Map(
					[...previous.agents, ...page.agents].map((row) => [row.id, row]),
				);
				setResult({
					q,
					request,
					res: {
						...page,
						hits: [...hits.values()],
						agents: [...agents.values()],
					},
				});
			})
			.catch(() => {
				if (!ctrl.signal.aborted) setContinuationFailed(true);
			})
			.finally(() => {
				if (continuation.current !== ctrl) return;
				continuation.current = null;
				setLoadingMore(false);
			});
	};
	useEffect(() => {
		if (off || !searchable(q)) return;
		const ctrl = new AbortController();
		const t = setTimeout(() => {
			const finish = (res?: MessageSearchResponse) => {
				if (!ctrl.signal.aborted) setResult({ q, request, res });
			};
			searchMessages(q, { signal: ctrl.signal, saved })
				.then(finish)
				.catch(() => finish());
		}, 200);
		return () => {
			clearTimeout(t);
			ctrl.abort();
		};
	}, [q, off, request, saved]);
	if (off || !searchable(q)) return { kind: "idle" };
	if (!result || result.q !== q || result.request !== request)
		return { kind: "loading" };
	return result.res
		? {
				kind: "done",
				res: result.res,
				retry,
				more,
				loadingMore,
				continuationFailed,
			}
		: { kind: "error", retry };
}

export function SearchRetry({
	children,
	retry,
}: {
	children: string;
	retry: () => void;
}) {
	return (
		<span role="status" className="msr-state is-row">
			<span className="msr-state-text">{children}</span>
			<button type="button" className="msr-retry" onClick={retry}>
				Retry
			</button>
		</span>
	);
}

function Partial({ missing, retry }: { missing: string[]; retry: () => void }) {
	const [open, setOpen] = useState(false);
	return (
		<span className="msr-partial">
			<SearchRetry retry={retry}>
				{missing.length
					? `${plural(missing.length, "machine")} did not answer.`
					: "Some machines did not answer."}
			</SearchRetry>
			{missing.length > 0 && (
				<button
					type="button"
					className="msr-retry msr-details"
					aria-expanded={open}
					onClick={() => setOpen(!open)}
				>
					{open ? "Hide details" : "Details"}
				</button>
			)}
			{open && <span className="msr-missing">{missing.join(", ")}</span>}
		</span>
	);
}

export function SearchMessageStatus({
	result,
	emptyLabel = "No messages match",
	asListItem = false,
}: {
	result: Result;
	emptyLabel?: string;
	asListItem?: boolean;
}) {
	const wrap = (node: React.ReactNode, cls = "msr-state") =>
		asListItem ? <ListItem title={node} /> : <p className={cls}>{node}</p>;
	if (result.kind === "loading")
		return wrap(
			<span className="msr-state is-row" role="status">
				<LoaderCircleIcon className="ds-spin-anim size-4" aria-hidden="true" />
				Searching messages…
			</span>,
		);
	if (result.kind === "error")
		return wrap(
			<SearchRetry retry={result.retry}>
				Could not search messages.
			</SearchRetry>,
			"msr-state is-error",
		);
	if (result.kind !== "done") return null;
	if (!result.res.partial && result.res.hits.length === 0)
		return wrap(
			<span className="msr-state is-row" role="status">
				{emptyLabel}
			</span>,
		);
	if (result.res.partial)
		return wrap(
			<Partial missing={result.res.missing ?? []} retry={result.retry} />,
			"msr-state is-partial",
		);
	return null;
}

export function SessionMatches({
	query,
	titlesOnly,
}: {
	query: string;
	titlesOnly?: boolean;
}) {
	const at = useQuery(
		{ ...defs.search(query), enabled: !!query, retry: false },
		queryClient,
	);
	if (!query) return null;
	if (at.isError)
		return (
			<p className="msr-state">
				<SearchRetry retry={() => void at.refetch()}>
					Could not search agents and conversations.
				</SearchRetry>
			</p>
		);
	if (at.isPending && titlesOnly) return null;
	if (at.isPending)
		return (
			<LoadingRows rows={3} avatar label="Searching agents and conversations" />
		);
	const agents = titlesOnly
		? at.data.agents.filter(
				(a) => a.conversationTitle && a.conversationTitle !== a.name,
			)
		: at.data.agents;
	if (!agents.length) return null;
	return (
		<GroupedList title="Agents and conversations">
			{agents.map((agent) => (
				<ListItem
					key={agent.id}
					className="msr-row"
					link
					linkComponent="button"
					title={agent.conversationTitle || agent.name}
					text={
						agent.conversationTitle
							? `${agent.name} · ${agent.machine}`
							: agent.machine
					}
					media={<AgentAvatar harness={agent.harness} size="sm" />}
					onClick={() => navigate({ view: "agent", id: agent.id })}
				/>
			))}
		</GroupedList>
	);
}

export function HitRow({
	hit,
	res,
	q,
}: {
	hit: MessageHit;
	res: MessageSearchResponse;
	q: string;
}) {
	const a = res.agents.find((x) => x.id === hit.agentId);
	return (
		<ListItem
			className="msr-row"
			link
			linkComponent="button"
			chevron={false}
			media={
				a ? (
					<span className="mr-3 in-[.k-list]:m-0">
						<AgentAvatar harness={a.harness} size="sm" />
					</span>
				) : undefined
			}
			title={
				<strong className="font-semibold">
					{a?.conversationTitle ?? a?.name ?? "Conversation"}
				</strong>
			}
			after={
				<time dateTime={new Date(hit.ts).toISOString()}>
					{timeText(hit.ts, "short")}
				</time>
			}
			text={<Snippet hit={hit} />}
			onClick={() => openHit(hit, q)}
		/>
	);
}

export function SavedSessions({ query }: { query: string }) {
	return (
		<>
			{(["local", "peers"] as const).map((scope) => (
				<SavedGroup key={scope} q={query.trim()} scope={scope} />
			))}
		</>
	);
}

function SavedGroup({ q, scope }: { q: string; scope: SavedScope }) {
	const saved = useQuery(
		{
			queryKey: ["savedSessions", q, scope],
			queryFn: ({ signal }) => savedSessions(q, scope, signal),
			retry: false,
			staleTime: 5000,
		},
		queryClient,
	);
	if (q && saved.isError)
		return (
			<p className="msr-state">
				<SearchRetry
					retry={() => void saved.refetch()}
				>{`Could not search ${savedScopes[scope].toLowerCase()}.`}</SearchRetry>
			</p>
		);
	if (!saved.data?.length) return null;
	return (
		<GroupedList title={savedScopes[scope]}>
			{saved.data.map((s) => (
				<ListItem
					link
					linkComponent="button"
					key={s.id}
					title={s.name}
					text={[s.machine, s.project ?? s.harness].filter(Boolean).join(" · ")}
					after={timeText(s.lastSeen, "short")}
					linkProps={{
						type: "button",
						onClick: () => navigate({ view: "agent", id: s.id }),
					}}
				/>
			))}
		</GroupedList>
	);
}
