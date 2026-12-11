import {
	hashKey,
	keepPreviousData,
	type UseQueryResult,
	useInfiniteQuery,
	useQuery,
} from "@tanstack/react-query";
import {
	useCallback,
	useEffect,
	useMemo,
	useRef,
	useSyncExternalStore,
} from "react";
import type {
	AgentRow,
	AgentSort,
	AttentionItem,
	TranscriptEvent,
	TreeGroup,
	TreeSort,
} from "../api/types.ts";
import { selectApprovalItem } from "../lib/approval-item.ts";
import { useNow } from "./clock.ts";
import { keys } from "./keys.ts";
import type { ApprovalSeen } from "./live.ts";
import { type TranscriptData, transcriptPending } from "./patch.ts";
import {
	agentsPageFn,
	defs,
	fetchEarlierTranscript,
	fetchMoreTree,
	type LiveDef,
	transcriptDef,
} from "./queries.ts";
import {
	followedTranscript,
	live,
	queryClient,
	watchTranscript,
} from "./runtime.ts";

export { keys, live, queryClient };

export function useCovered(queryKey: readonly unknown[]): boolean {
	const hash = hashKey(queryKey);
	return useSyncExternalStore(
		(fn) => live.subscribeState(fn),
		() => live.isCovered(hash),
		() => false,
	);
}

export function useLive<T>(
	def: LiveDef<T>,
	opts: {
		enabled?: boolean;
		keepPrevious?: boolean;
		pollWhile?: (data: T | undefined) => boolean;
	} = {},
): UseQueryResult<T> {
	const covered = useCovered(def.queryKey);
	const pollWhile = opts.pollWhile;
	return useQuery(
		{
			queryKey: def.queryKey,
			queryFn: def.queryFn,
			refetchInterval: !covered
				? def.poll
				: pollWhile
					? (query) => (pollWhile(query.state.data) ? def.poll : false)
					: false,
			...(def.staleTime !== undefined ? { staleTime: def.staleTime } : {}),
			enabled: opts.enabled ?? true,
			...(opts.keepPrevious ? { placeholderData: keepPreviousData } : {}),
		},
		queryClient,
	) as UseQueryResult<T>;
}

type ConnectionState = "live" | "reconnecting" | "offline";

export function useConnection(): ConnectionState {
	return useSyncExternalStore(
		(fn) => {
			const off = live.subscribeState(fn);
			addEventListener("online", fn);
			addEventListener("offline", fn);
			return () => {
				off();
				removeEventListener("online", fn);
				removeEventListener("offline", fn);
			};
		},
		() => connectionState(live.state, navigator.onLine),
		() => "reconnecting",
	);
}

function connectionState(
	stream: typeof live.state,
	online: boolean,
): ConnectionState {
	if (stream === "open") return "live";
	return online ? "reconnecting" : "offline";
}

export function useLiveEvent<K extends Parameters<typeof live.on>[0]>(
	type: K,
	fn: Parameters<typeof live.on<K>>[1],
) {
	const ref = useRef(fn);
	ref.current = fn;
	useEffect(
		() =>
			live.on(type, ((v: never) =>
				(ref.current as (x: never) => void)(v)) as never),
		[type],
	);
}

export function useTree(p: {
	group: TreeGroup;
	filter: string;
	sort: TreeSort;
}) {
	const def = defs.tree(queryClient, p.group, p.filter, p.sort);
	const q = useLive(def, { keepPrevious: true });
	const fetchMore = useCallback(
		() => fetchMoreTree(queryClient, def.queryKey),
		[hashKey(def.queryKey)],
	);
	return { ...q, fetchMore };
}

export function useAgents(p: {
	selector: string;
	sort?: AgentSort;
	limit?: number;
	enabled?: boolean;
}) {
	const sort = p.sort ?? "attention";
	const limit = p.limit ?? 50;
	const queryKey = keys.agents(p.selector, sort, limit);
	const covered = useCovered(queryKey);
	const q = useInfiniteQuery(
		{
			queryKey,
			queryFn: agentsPageFn(p.selector, sort, limit),
			initialPageParam: null as string | null,
			getNextPageParam: (last) => last.nextCursor,
			refetchInterval: covered ? false : 2000,
			placeholderData: keepPreviousData,
			enabled: p.enabled ?? true,
		},
		queryClient,
	);
	const items = useMemo(
		() => q.data?.pages.flatMap((pg) => pg.items) ?? [],
		[q.data],
	);
	const first = q.data?.pages[0];
	return {
		...q,
		items,
		total: first?.total ?? 0,
		machines: first?.machines ?? 0,
		totals: first?.totals,
	};
}

export const useAgent = (id: string | null) =>
	useLive<AgentRow>(defs.agent(id ?? ""), {
		enabled: id !== null,
	});

const useAttention = () => useLive(defs.attention());

function useNeedsYou(): { items: AttentionItem[]; count: number } {
	const { data } = useAttention();
	return useMemo(
		() => ({ items: data?.items ?? [], count: data?.items.length ?? 0 }),
		[data],
	);
}

export const useSearch = (q: string) =>
	useLive(defs.search(q), { enabled: q.trim() !== "", keepPrevious: true });

export const useReceipts = (messageId: string | null) =>
	useLive(defs.receipts(messageId ?? ""), { enabled: messageId !== null });

function useApprovals(): ApprovalSeen[] {
	const { data } = useQuery(
		{
			queryKey: keys.approvals(),
			queryFn: () =>
				queryClient.getQueryData<ApprovalSeen[]>(keys.approvals()) ?? [],
			staleTime: Number.POSITIVE_INFINITY,
			initialData: [],
		},
		queryClient,
	);
	return data;
}

export function useApprovalItem(
	agentId: string,
	knownAgent?: (id: string) => AgentRow | null,
): AttentionItem | undefined {
	const { items } = useNeedsYou();
	const seen = useApprovals();
	const now = useNow();
	return approvalItemFrom(agentId, items, seen, now, knownAgent);
}

function approvalItemFrom(
	agentId: string,
	attention: AttentionItem[],
	seen: ApprovalSeen[],
	now: number,
	findAgent: (id: string) => AgentRow | null = () => null,
): AttentionItem | undefined {
	return selectApprovalItem(
		agentId,
		attention,
		seen,
		now,
		(id) =>
			findAgent(id) ??
			queryClient.getQueryData<AgentRow>(keys.agent(id)) ??
			null,
	);
}

export function useTranscript(agentId: string | null, settled = false) {
	const def = transcriptDef(
		queryClient,
		agentId ?? "",
		() => live.flush(),
		watchTranscript,
		() => live.streamId,
		followedTranscript,
	);
	const q = useLive<TranscriptData>(def, {
		enabled: agentId !== null,
		...(settled ? {} : { pollWhile: transcriptPending }),
	});
	const loadEarlier = useCallback(
		() =>
			agentId
				? fetchEarlierTranscript(queryClient, agentId)
				: Promise.resolve(0),
		[agentId],
	);
	return {
		...q,
		events: q.data?.events ?? EMPTY_EVENTS,
		cursor: q.data?.cursor ?? null,
		available: q.data?.available ?? true,
		missing: q.data?.available === false ? q.data.missing : undefined,
		loadEarlier,
	};
}
const EMPTY_EVENTS: TranscriptEvent[] = [];

export function useSubagents(agentId: string | null, enabled = true) {
	return useLive(defs.subagents(agentId ?? ""), {
		enabled: enabled && agentId !== null,
	});
}

export const useSubagent = (id: string | null) =>
	useLive(defs.subagent(id ?? ""), { enabled: id !== null });

export const useSessions = () => useLive(defs.sessions());
export const usePasskeys = () => useLive(defs.passkeys());

export { useNow };
