import { useCallback, useEffect, useMemo, useState } from "react";
import { api, errorText } from "../../api/client.ts";
import type {
	AgentRow,
	RoomDetail,
	RoomKind,
	RoomRole,
	RoomSummary,
} from "../../api/types.ts";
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
	swarm: "Swarm Board",
	committee: "Committee",
	room: "Room",
};

export const FILTER_TABS: { key: KindFilter; label: string }[] = [
	{ key: "all", label: "All" },
	{ key: "swarm", label: "Swarm Boards" },
	{ key: "committee", label: "Committees" },
	{ key: "room", label: "Rooms" },
];

export const ROLES: RoomRole[] = [
	"member",
	"coordinator",
	"worker",
	"verifier",
	"monitor",
];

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
	const [rooms, setRooms] = useState<RoomSummary[]>([]);
	const [loadingRooms, setLoadingRooms] = useState(true);
	const [roomsError, setRoomsError] = useState<string | null>(null);
	const [detail, setDetail] = useState<RoomDetail | null>(null);
	const [loadingDetail, setLoadingDetail] = useState(false);
	const [detailError, setDetailError] = useState<string | null>(null);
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

	const loadRooms = useCallback(
		async (silent = false) => {
			if (!ready) return;
			if (!silent) setLoadingRooms(true);
			setRoomsError(null);
			try {
				const res = await api.rooms(showArchived);
				setRooms(res.items);
			} catch (err) {
				setRoomsError(errorText(err, "Could not load rooms."));
			} finally {
				if (!silent) setLoadingRooms(false);
			}
		},
		[ready, showArchived],
	);

	useEffect(() => {
		void loadRooms(rooms.length > 0);
	}, [loadRooms, rev]);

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

	const activeSlug = useMemo(() => {
		if (arg) return arg;
		if (mobile) return "";
		return filteredRooms[0]?.slug ?? rooms[0]?.slug ?? "";
	}, [arg, mobile, filteredRooms, rooms]);

	const loadDetail = useCallback(
		async (slug: string, silent = false) => {
			if (!ready || !slug) {
				setDetail(null);
				return;
			}
			if (!silent) setLoadingDetail(true);
			setDetailError(null);
			try {
				const d = await api.room(slug, { limit: 150 });
				setDetail(d);
			} catch (err) {
				setDetailError(errorText(err, `Could not load room:${slug}.`));
			} finally {
				if (!silent) setLoadingDetail(false);
			}
		},
		[ready],
	);

	useEffect(() => {
		if (!activeSlug) {
			setDetail(null);
			setDetailError(null);
			return;
		}
		const sameRoom = detail?.room.slug === activeSlug;
		void loadDetail(activeSlug, sameRoom);
	}, [activeSlug, loadDetail, rev]);

	const agents = useMemo(() => collectKnownAgents(liveAgents), [liveAgents]);

	const refreshNow = useCallback(
		async (slug?: string) => {
			await Promise.all([
				loadRooms(true),
				slug ? loadDetail(slug, true) : Promise.resolve(),
			]);
		},
		[loadRooms, loadDetail],
	);

	return {
		kindFilter,
		setKindFilter,
		showArchived,
		setShowArchived,
		rooms,
		filteredRooms,
		loadingRooms,
		roomsError,
		activeSlug,
		detail,
		loadingDetail,
		detailError,
		agents,
		modal,
		setModal,
		closeModal,
		refreshNow,
	};
}
