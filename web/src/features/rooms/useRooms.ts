import { useQuery } from "@tanstack/react-query";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { api } from "../../api/client.ts";
import type { AgentRow, RoomKind, RoomRole } from "../../api/types.ts";
import { queryClient } from "../../data/runtime.ts";
import { navigate } from "../../lib/router.ts";
import {
	agentRows,
	can,
	hello,
	recent,
	roomsVersion,
} from "../../lib/store.ts";

export type KindFilter = "all" | RoomKind;
export type ModalMode = "create" | "committee" | "advisor";

export const KIND_LABEL: Record<RoomKind, string> = {
	swarm: "Mentions only",
	committee: "Review",
	room: "Discussion",
};

export const FILTER_TABS: { key: KindFilter; label: string }[] = [
	{ key: "all", label: "All" },
	{ key: "swarm", label: "Mentions only" },
	{ key: "committee", label: "Reviews" },
	{ key: "room", label: "Discussions" },
];

export const ROLES: RoomRole[] = [
	"member",
	"coordinator",
	"worker",
	"verifier",
	"monitor",
];

/** Fetched agents plus the ones the app already knows, for pickers. */
export const knownAgents = (fetched: AgentRow[] = []) =>
	collectKnownAgents(fetched);

function collectKnownAgents(fetched: AgentRow[]): AgentRow[] {
	const byId = new Map<string, AgentRow>();
	for (const a of fetched) byId.set(a.id, a);
	for (const a of recent.value) if (!byId.has(a.id)) byId.set(a.id, a);
	for (const a of agentRows.value.values())
		if (!byId.has(a.id)) byId.set(a.id, a);
	return [...byId.values()].filter((a) => !a.archived && a.state !== "offline");
}

export function useRoomsData(
	arg: string,
	params: Record<string, string>,
	mobile: boolean,
) {
	const rev = roomsVersion.value;
	const ready = Boolean(hello.value) && can("rooms");
	const [kindFilter, setKindFilter] = useState<KindFilter>("all");
	const [showArchived, setShowArchived] = useState(false);
	const list = useQuery(
		{
			queryKey: ["rooms", showArchived],
			queryFn: () => api.rooms(showArchived),
			enabled: ready,
			retry: false,
		},
		queryClient,
	);
	const rooms = list.data?.items ?? [];
	const loadingRooms = list.isPending;
	const roomsError = list.error && !list.data ? list.error : null;
	const [liveAgents, setLiveAgents] = useState<AgentRow[]>([]);
	const [modal, setModal] = useState<ModalMode | null>(() => {
		const a = params.action;
		return a === "committee" || a === "advisor" || a === "create" ? a : null;
	});

	useEffect(() => {
		const a = params.action;
		if (a === "committee" || a === "advisor" || a === "create") setModal(a);
	}, [params.action]);

	const closeModal = useCallback(() => {
		setModal(null);
		if (params.action) {
			navigate(
				{ view: "page", name: "rooms", ...(arg ? { arg } : {}) },
				{ replace: true },
			);
		}
	}, [arg, params.action]);

	useEffect(() => {
		if (!ready) return;
		let alive = true;
		api
			.agents({ limit: 80 })
			.then((res) => {
				if (alive) setLiveAgents(res.items);
			})
			.catch(() => {});
		return () => {
			alive = false;
		};
	}, [ready]);

	const filteredRooms = useMemo(() => {
		return rooms.filter((r) => {
			if (!showArchived && r.archived) return false;
			if (kindFilter !== "all" && r.kind !== kindFilter) return false;
			return true;
		});
	}, [rooms, showArchived, kindFilter]);

	// The newest group opens by default, and stays open while it is in the
	// list: a message in another group changes the order.
	const auto = useRef("");
	const activeSlug = useMemo(() => {
		if (arg || mobile) auto.current = "";
		else if (!filteredRooms.some((r) => r.slug === auto.current))
			auto.current = filteredRooms[0]?.slug ?? "";
		return arg || auto.current;
	}, [arg, mobile, filteredRooms]);

	const room = useQuery(
		{
			queryKey: ["room", activeSlug],
			queryFn: () => api.room(activeSlug, { limit: 150 }),
			enabled: ready && !!activeSlug,
			retry: false,
		},
		queryClient,
	);
	const detail = room.data ?? null;
	const loadingDetail = !!activeSlug && room.isPending;
	const detailError = room.error && !room.data ? room.error : null;
	const agents = useMemo(() => collectKnownAgents(liveAgents), [liveAgents]);
	const refreshNow = useCallback(async (slug?: string) => {
		await Promise.all([
			queryClient.invalidateQueries({ queryKey: ["rooms"] }),
			slug && queryClient.invalidateQueries({ queryKey: ["room", slug] }),
		]);
	}, []);
	useEffect(() => {
		if (rev) void refreshNow(activeSlug);
	}, [rev, activeSlug, refreshNow]);

	return {
		kindFilter,
		setKindFilter,
		showArchived,
		setShowArchived,
		rooms,
		filteredRooms,
		loadingRooms,
		roomsError,
		retryRooms: () => list.refetch(),
		filtered: rooms.length > filteredRooms.length,
		showAll: () => setKindFilter("all"),
		activeSlug,
		detail,
		loadingDetail,
		detailError,
		retryDetail: () => room.refetch(),
		agents,
		modal,
		setModal,
		closeModal,
		refreshNow,
	};
}
