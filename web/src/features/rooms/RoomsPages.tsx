import {
	ArrowUpRightIcon,
	ChevronDownIcon,
	ChevronRightIcon,
	EyeIcon,
	FolderIcon,
	MessagesSquareIcon,
	PinIcon,
	PlusIcon,
	ReplyIcon,
	SendIcon,
	SparklesIcon,
	UsersIcon,
	XIcon,
} from "lucide-react";
import {
	type FormEvent,
	Fragment,
	type ReactNode,
	useCallback,
	useEffect,
	useMemo,
	useRef,
	useState,
} from "react";
import { ApiError, api } from "../../api/client.ts";
import type {
	AgentRow,
	RoomDetail,
	RoomKind,
	RoomMemberInfo,
	RoomMessageInfo,
	RoomRole,
	RoomSummary,
} from "../../api/types.ts";
import { Layer } from "../../components/desktop/Layer.tsx";
import {
	AgentAvatar,
	ago,
	harnessName,
	plural,
	StatusDot,
} from "../../ds/index.ts";
import { fullDate } from "../../lib/format.ts";
import type { PageProps } from "../../lib/registry.tsx";
import { navigate } from "../../lib/router.ts";
import { observer } from "../../lib/signals.ts";
import {
	agentRows,
	can,
	hello,
	recent,
	roomsVersion,
	showToast,
} from "../../lib/store.ts";
import { IonButton } from "../../mobile/ionic.ts";
import { PageShell } from "../../mobile/ui/PageShell.tsx";
import { SheetShell } from "../../mobile/ui/SheetShell.tsx";

type KindFilter = "all" | RoomKind;
type ModalMode = "create" | "committee" | "advisor";

const KIND_LABEL: Record<RoomKind, string> = {
	swarm: "Swarm Board",
	committee: "Committee",
	room: "Room",
};

const FILTER_TABS: { key: KindFilter; label: string }[] = [
	{ key: "all", label: "All" },
	{ key: "swarm", label: "Swarm Boards" },
	{ key: "committee", label: "Committees" },
	{ key: "room", label: "Rooms" },
];

const ROLES: RoomRole[] = [
	"member",
	"coordinator",
	"worker",
	"verifier",
	"monitor",
];

const MENTION_TOKEN_RE = /(@[a-zA-Z0-9._:@/-]{1,64})/g;

function errorText(err: unknown, fallback: string): string {
	if (err instanceof ApiError) return err.message;
	if (err instanceof Error && err.message) return err.message;
	return fallback;
}

function slugifyTitle(raw: string): string {
	const cleaned = raw
		.toLowerCase()
		.replace(/[^a-z0-9_-]+/g, "-")
		.replace(/^-+|-+$/g, "")
		.slice(0, 48);
	return cleaned;
}

function renderBodyWithMentions(body: string): ReactNode {
	const parts = body.split(MENTION_TOKEN_RE);
	return parts.map((part, idx) =>
		part.startsWith("@") && part.length > 1 ? (
			<span key={`${idx}-${part}`} className="rooms-mention">
				{part}
			</span>
		) : (
			<Fragment key={idx}>{part}</Fragment>
		),
	);
}

function collectKnownAgents(fetched: AgentRow[]): AgentRow[] {
	const byId = new Map<string, AgentRow>();
	for (const a of fetched) byId.set(a.id, a);
	for (const a of recent.value) if (!byId.has(a.id)) byId.set(a.id, a);
	for (const a of agentRows.value.values())
		if (!byId.has(a.id)) byId.set(a.id, a);
	return [...byId.values()].filter((a) => !a.archived && a.state !== "offline");
}

function useRoomsData(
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

function RoomFilterBar({
	kindFilter,
	setKindFilter,
	showArchived,
	setShowArchived,
	compact = false,
}: {
	kindFilter: KindFilter;
	setKindFilter: (k: KindFilter) => void;
	showArchived: boolean;
	setShowArchived: (v: boolean) => void;
	compact?: boolean;
}) {
	return (
		<div className={`rooms-filters${compact ? " is-compact" : ""}`}>
			<div className="rooms-tabs" role="tablist" aria-label="Room kind filter">
				{FILTER_TABS.map((t) => {
					const active = kindFilter === t.key;
					return (
						<button
							key={t.key}
							type="button"
							role="tab"
							aria-selected={active}
							className={`rooms-tab${active ? " is-active" : ""}`}
							title={`Filter: ${t.label}`}
							onClick={() => setKindFilter(t.key)}
						>
							{t.label}
						</button>
					);
				})}
			</div>
			<label className="rooms-archived-toggle">
				<input
					type="checkbox"
					checked={showArchived}
					onChange={(e) => setShowArchived(e.currentTarget.checked)}
				/>
				<span>Show archived</span>
			</label>
		</div>
	);
}

function RoomListItem({
	room,
	selected,
	onOpen,
}: {
	room: RoomSummary;
	selected: boolean;
	onOpen: (slug: string) => void;
}) {
	return (
		<button
			type="button"
			className={`rooms-item${selected ? " is-selected" : ""}${room.archived ? " is-archived" : ""}`}
			aria-current={selected ? "page" : undefined}
			title={`Open room:${room.slug}`}
			data-room-slug={room.slug}
			onClick={() => onOpen(room.slug)}
		>
			<div className="rooms-item-top">
				<span className={`rooms-kind-pill is-${room.kind}`}>
					{KIND_LABEL[room.kind]}
				</span>
				{room.archived && <span className="rooms-arch-pill">Archived</span>}
				<span className="rooms-item-time" title={fullDate(room.updatedAt)}>
					{ago(room.updatedAt)}
				</span>
			</div>
			<div className="rooms-item-title">{room.title}</div>
			<div className="rooms-item-slug">room:{room.slug}</div>
			{room.goal && <div className="rooms-item-goal">{room.goal}</div>}
			{room.latestMessage && (
				<div className="rooms-item-preview">
					<strong>{room.latestMessage.fromName}:</strong>{" "}
					{room.latestMessage.body}
				</div>
			)}
			<div className="rooms-item-meta">
				<span>{plural(room.memberCount, "member")}</span>
				<span>·</span>
				<span>{plural(room.messageCount, "message")}</span>
				{room.pinnedCount > 0 && (
					<>
						<span>·</span>
						<span>{room.pinnedCount} pinned</span>
					</>
				)}
			</div>
		</button>
	);
}

function MemberRoster({
	room,
	agents,
	onRefresh,
	mobile,
}: {
	room: RoomSummary;
	agents: AgentRow[];
	onRefresh: (slug?: string) => Promise<void>;
	mobile?: boolean;
}) {
	const [adding, setAdding] = useState(false);
	const [memberSpec, setMemberSpec] = useState("");
	const [role, setRole] = useState<RoomRole>("member");
	const [busy, setBusy] = useState(false);
	const [error, setError] = useState<string | null>(null);

	const memberIds = useMemo(
		() => new Set(room.members.map((m) => m.memberId)),
		[room.members],
	);
	const candidates = useMemo(
		() => agents.filter((a) => !memberIds.has(a.id)).slice(0, 8),
		[agents, memberIds],
	);

	async function addMember(spec: string) {
		const trimmed = spec.trim();
		if (!trimmed || busy) return;
		setBusy(true);
		setError(null);
		try {
			await api.addRoomMember(room.slug, trimmed, role);
			setMemberSpec("");
			setAdding(false);
			showToast(`Added member to room:${room.slug}`);
			await onRefresh(room.slug);
		} catch (err) {
			setError(errorText(err, "Could not add member."));
		} finally {
			setBusy(false);
		}
	}

	async function removeMember(m: RoomMemberInfo) {
		if (busy) return;
		setBusy(true);
		try {
			await api.removeRoomMember(room.slug, m.memberId);
			showToast(`Removed ${m.memberName}`);
			await onRefresh(room.slug);
		} catch (err) {
			showToast(errorText(err, "Could not remove member."), "warn");
		} finally {
			setBusy(false);
		}
	}

	return (
		<div className="rooms-roster-wrap">
			<div className="rooms-roster" role="group" aria-label="Room roster">
				{room.members.map((m) => (
					<span key={m.memberId} className="rooms-member-chip">
						<AgentAvatar
							harness={m.harness ?? (m.role === "operator" ? "cli" : "other")}
							size="xs"
						/>
						{m.status && (
							<StatusDot state={m.status} live={m.status === "busy"} />
						)}
						<span className="rooms-member-name">{m.memberName}</span>
						<span className="rooms-member-role">{m.role}</span>
						{m.role !== "operator" && (
							<button
								type="button"
								className="rooms-member-rm"
								aria-label={`Remove ${m.memberName}`}
								title={`Remove ${m.memberName}`}
								disabled={busy}
								onClick={() => void removeMember(m)}
							>
								<XIcon className="size-3" aria-hidden="true" />
							</button>
						)}
					</span>
				))}
				<button
					type="button"
					className="rooms-add-member-btn"
					title="Add a member to this room"
					aria-expanded={adding}
					onClick={() => {
						setError(null);
						setAdding((v) => !v);
					}}
				>
					<PlusIcon className="size-3.5" aria-hidden="true" />
					<span>Add member</span>
				</button>
			</div>

			{adding && (
				<div className={`rooms-add-popover${mobile ? " is-mobile" : ""}`}>
					<form
						className="rooms-add-form"
						onSubmit={(e) => {
							e.preventDefault();
							void addMember(memberSpec);
						}}
					>
						<input
							type="text"
							className="ctrl-input is-mono"
							aria-label="Member address or selector"
							placeholder="agent:name or select:project=..."
							value={memberSpec}
							onChange={(e) => setMemberSpec(e.currentTarget.value)}
							disabled={busy}
						/>
						<select
							className="ctrl-select rooms-role-select"
							aria-label="Member role"
							value={role}
							onChange={(e) => setRole(e.currentTarget.value as RoomRole)}
							disabled={busy}
						>
							{ROLES.map((r) => (
								<option key={r} value={r}>
									{r}
								</option>
							))}
						</select>
						<button
							type="submit"
							className="ctrl-btn is-sm is-primary"
							title="Add member to room"
							disabled={busy || !memberSpec.trim()}
						>
							Add
						</button>
						<button
							type="button"
							className="ctrl-btn is-sm"
							title="Close member picker"
							onClick={() => setAdding(false)}
						>
							Cancel
						</button>
					</form>
					{candidates.length > 0 && (
						<div className="rooms-quick-picks">
							<span className="rooms-quick-label">Live agents:</span>
							{candidates.map((a) => (
								<button
									key={a.id}
									type="button"
									className="rooms-pick-chip"
									title={`Add ${a.name} (${harnessName(a.harness)})`}
									disabled={busy}
									onClick={() => void addMember(`agent:${a.id}`)}
								>
									<AgentAvatar harness={a.harness} size="xs" />
									<span>{a.name}</span>
								</button>
							))}
						</div>
					)}
					{error && (
						<p className="ctrl-alert" role="alert">
							{error}
						</p>
					)}
				</div>
			)}
		</div>
	);
}

function RoomWorkspace({
	detail,
	agents,
	onRefresh,
	mobile = false,
	showHeader = true,
}: {
	detail: RoomDetail;
	agents: AgentRow[];
	onRefresh: (slug?: string) => Promise<void>;
	mobile?: boolean;
	showHeader?: boolean;
}) {
	const { room, messages, pinned } = detail;
	const [editingGoal, setEditingGoal] = useState(false);
	const [goalDraft, setGoalDraft] = useState(room.goal ?? "");
	const [savingGoal, setSavingGoal] = useState(false);
	const [pinnedOpen, setPinnedOpen] = useState(true);
	const [body, setBody] = useState("");
	const [pinOnSend, setPinOnSend] = useState(false);
	const [replyTo, setReplyTo] = useState<RoomMessageInfo | null>(null);
	const [sending, setSending] = useState(false);
	const [sendError, setSendError] = useState<string | null>(null);
	const [archiving, setArchiving] = useState(false);
	const [pinBusyId, setPinBusyId] = useState<string | null>(null);
	const inputRef = useRef<HTMLTextAreaElement | null>(null);
	const threadEndRef = useRef<HTMLDivElement | null>(null);
	const lastRoomSlug = useRef(room.slug);
	const lastCount = useRef(messages.length);

	useEffect(() => {
		setGoalDraft(room.goal ?? "");
		setEditingGoal(false);
	}, [room.slug, room.goal]);

	useEffect(() => {
		if (lastRoomSlug.current !== room.slug) {
			lastRoomSlug.current = room.slug;
			lastCount.current = messages.length;
			setReplyTo(null);
			setSendError(null);
			return;
		}
		if (messages.length > lastCount.current) {
			lastCount.current = messages.length;
			threadEndRef.current?.scrollIntoView({ block: "end" });
		}
	}, [room.slug, messages.length]);

	const messageById = useMemo(
		() => new Map(messages.map((m) => [m.id, m])),
		[messages],
	);

	function insertMention(token: string) {
		const prefix = body.length > 0 && !/\s$/.test(body) ? " " : "";
		setBody((prev) => `${prev}${prefix}${token} `);
		inputRef.current?.focus();
	}

	async function saveGoal(next: string | null) {
		if (savingGoal) return;
		setSavingGoal(true);
		try {
			await api.createRoom({
				slug: room.slug,
				title: room.title,
				kind: room.kind,
				goal: next,
			});
			setEditingGoal(false);
			showToast(next ? "Updated room goal" : "Cleared room goal");
			await onRefresh(room.slug);
		} catch (err) {
			showToast(errorText(err, "Could not update goal."), "warn");
		} finally {
			setSavingGoal(false);
		}
	}

	async function toggleArchive() {
		if (archiving) return;
		setArchiving(true);
		try {
			await api.archiveRoom(room.slug, !room.archived);
			showToast(
				room.archived
					? `Restored room:${room.slug}`
					: `Archived room:${room.slug}`,
			);
			await onRefresh(room.slug);
		} catch (err) {
			showToast(errorText(err, "Could not update archive status."), "warn");
		} finally {
			setArchiving(false);
		}
	}

	async function togglePin(msg: RoomMessageInfo) {
		if (pinBusyId) return;
		setPinBusyId(msg.id);
		try {
			await api.pinRoomMessage(room.slug, msg.id, !msg.pinned);
			await onRefresh(room.slug);
		} catch (err) {
			showToast(errorText(err, "Could not update pin."), "warn");
		} finally {
			setPinBusyId(null);
		}
	}

	async function sendMessage(e?: FormEvent) {
		e?.preventDefault();
		const trimmed = body.trim();
		if (!trimmed || sending) return;
		setSending(true);
		setSendError(null);
		try {
			await api.postRoomMessage(room.slug, {
				body: trimmed,
				pinned: pinOnSend,
				replyTo: replyTo?.id ?? null,
			});
			setBody("");
			setPinOnSend(false);
			setReplyTo(null);
			await onRefresh(room.slug);
		} catch (err) {
			setSendError(errorText(err, "Could not send message."));
		} finally {
			setSending(false);
		}
	}

	const mentionTargets = useMemo(() => {
		const seen = new Set<string>();
		const out: RoomMemberInfo[] = [];
		for (const m of room.members) {
			if (m.role === "operator") continue;
			const key = m.memberName.toLowerCase();
			if (seen.has(key)) continue;
			seen.add(key);
			out.push(m);
		}
		return out;
	}, [room.members]);

	return (
		<div className={`rooms-workspace${mobile ? " is-mobile" : ""}`}>
			<header className="rooms-board-head">
				{showHeader && (
					<div className="rooms-board-title-row">
						<div className="rooms-board-id">
							<div className="rooms-board-title-line">
								<h2>{room.title}</h2>
								<span className={`rooms-kind-pill is-${room.kind}`}>
									{KIND_LABEL[room.kind]}
								</span>
								{room.archived && (
									<span className="rooms-arch-pill">Archived</span>
								)}
							</div>
							<span className="rooms-slug-badge">room:{room.slug}</span>
						</div>
						<div className="rooms-board-actions">
							<button
								type="button"
								className="ctrl-btn is-sm"
								disabled={archiving}
								title={room.archived ? "Restore room" : "Archive room"}
								onClick={() => void toggleArchive()}
							>
								{room.archived ? (
									<ArrowUpRightIcon className="size-3.5" aria-hidden="true" />
								) : (
									<FolderIcon className="size-3.5" aria-hidden="true" />
								)}
								<span>{room.archived ? "Restore" : "Archive"}</span>
							</button>
						</div>
					</div>
				)}

				<div className="rooms-goal-banner">
					{editingGoal ? (
						<form
							className="rooms-goal-form"
							onSubmit={(e) => {
								e.preventDefault();
								void saveGoal(goalDraft.trim() || null);
							}}
						>
							<input
								type="text"
								className="ctrl-input"
								aria-label="Room goal"
								placeholder="Shared goal shown on this swarm board..."
								value={goalDraft}
								onChange={(e) => setGoalDraft(e.currentTarget.value)}
								disabled={savingGoal}
							/>
							<button
								type="submit"
								className="ctrl-btn is-sm is-primary"
								title="Save goal"
								disabled={savingGoal}
							>
								Save
							</button>
							<button
								type="button"
								className="ctrl-btn is-sm"
								title="Cancel editing goal"
								disabled={savingGoal}
								onClick={() => {
									setGoalDraft(room.goal ?? "");
									setEditingGoal(false);
								}}
							>
								Cancel
							</button>
						</form>
					) : (
						<div className="rooms-goal-view">
							<div className="rooms-goal-text">
								<span className="rooms-goal-label">Goal</span>
								<span>
									{room.goal || "No shared goal set for this board yet."}
								</span>
							</div>
							<div className="rooms-goal-btns">
								<button
									type="button"
									className="ctrl-btn is-sm"
									title="Edit room goal"
									onClick={() => setEditingGoal(true)}
								>
									{room.goal ? "Edit goal" : "Set goal"}
								</button>
								{room.goal && (
									<button
										type="button"
										className="ctrl-btn is-sm"
										title="Clear room goal"
										disabled={savingGoal}
										onClick={() => void saveGoal(null)}
									>
										Clear
									</button>
								)}
							</div>
						</div>
					)}
				</div>

				<MemberRoster
					room={room}
					agents={agents}
					onRefresh={onRefresh}
					mobile={mobile}
				/>
			</header>

			{pinned.length > 0 && (
				<section className="rooms-pinned-strip" aria-label="Pinned briefs">
					<button
						type="button"
						className="rooms-pinned-toggle"
						aria-expanded={pinnedOpen}
						title="Toggle pinned briefs"
						onClick={() => setPinnedOpen((v) => !v)}
					>
						{pinnedOpen ? (
							<ChevronDownIcon className="size-3.5" aria-hidden="true" />
						) : (
							<ChevronRightIcon className="size-3.5" aria-hidden="true" />
						)}
						<PinIcon className="size-3.5" aria-hidden="true" />
						<span>Pinned briefs ({pinned.length})</span>
					</button>
					{pinnedOpen && (
						<div className="rooms-pinned-cards">
							{pinned.map((p) => (
								<article key={p.id} className="rooms-pinned-card">
									<div className="rooms-pinned-card-head">
										<span className="rooms-msg-seq">#{p.seq}</span>
										<strong>{p.fromName}</strong>
										<span
											className="rooms-msg-time"
											title={fullDate(p.createdAt)}
										>
											{ago(p.createdAt)}
										</span>
										<button
											type="button"
											className="rooms-pin-btn"
											title="Unpin brief"
											disabled={pinBusyId === p.id}
											onClick={() => void togglePin(p)}
										>
											Unpin
										</button>
									</div>
									<p className="rooms-pinned-body">
										{renderBodyWithMentions(p.body)}
									</p>
								</article>
							))}
						</div>
					)}
				</section>
			)}

			<div className="rooms-thread" role="log" aria-label="Room messages">
				{messages.length === 0 ? (
					<div className="rooms-empty-thread">
						<MessagesSquareIcon className="size-6" aria-hidden="true" />
						<p>No messages yet. Post a brief or @mention a member to begin.</p>
					</div>
				) : (
					messages.map((m) => {
						const parent = m.replyTo ? messageById.get(m.replyTo) : undefined;
						return (
							<article
								key={m.id}
								className={`rooms-msg${m.pinned ? " is-pinned" : ""}${m.fromKind === "operator" ? " is-operator" : ""}`}
								data-seq={m.seq}
							>
								<header className="rooms-msg-head">
									<AgentAvatar
										harness={
											m.fromHarness ??
											(m.fromKind === "operator" ? "cli" : "other")
										}
										size="sm"
									/>
									<span className="rooms-msg-author">{m.fromName}</span>
									{m.fromKind === "operator" ? (
										<span className="rooms-sender-pill is-op">Operator</span>
									) : m.fromHarness ? (
										<span className="rooms-sender-pill">
											{harnessName(m.fromHarness)}
										</span>
									) : null}
									<span className="rooms-msg-seq">#{m.seq}</span>
									<span
										className="rooms-msg-time"
										title={fullDate(m.createdAt)}
									>
										{ago(m.createdAt)}
									</span>
									<div className="rooms-msg-actions">
										<button
											type="button"
											className="rooms-msg-act"
											title={`Reply to #${m.seq}`}
											onClick={() => {
												setReplyTo(m);
												inputRef.current?.focus();
											}}
										>
											<ReplyIcon className="size-3.5" aria-hidden="true" />
											<span>Reply</span>
										</button>
										<button
											type="button"
											className={`rooms-msg-act${m.pinned ? " is-pinned" : ""}`}
											title={
												m.pinned ? "Unpin message" : "Pin message as brief"
											}
											disabled={pinBusyId === m.id}
											onClick={() => void togglePin(m)}
										>
											<PinIcon className="size-3.5" aria-hidden="true" />
											<span>{m.pinned ? "Unpin" : "Pin"}</span>
										</button>
									</div>
								</header>
								{m.replyTo && (
									<div className="rooms-reply-ref">
										Replying to{" "}
										{parent ? `#${parent.seq} (${parent.fromName})` : m.replyTo}
									</div>
								)}
								<div className="rooms-msg-body">
									{renderBodyWithMentions(m.body)}
								</div>
							</article>
						);
					})
				)}
				<div ref={threadEndRef} />
			</div>

			<form className="rooms-composer" onSubmit={(e) => void sendMessage(e)}>
				<div
					className="rooms-mention-bar"
					role="toolbar"
					aria-label="Quick mentions"
				>
					<button
						type="button"
						className="rooms-mention-chip"
						title="Insert @all mention"
						onClick={() => insertMention("@all")}
					>
						@all
					</button>
					{mentionTargets.map((m) => (
						<button
							key={m.memberId}
							type="button"
							className="rooms-mention-chip"
							title={`Insert @${m.memberName} mention`}
							onClick={() => insertMention(`@${m.memberName}`)}
						>
							@{m.memberName}
						</button>
					))}
				</div>

				{replyTo && (
					<div className="rooms-replying-bar">
						<span>
							Replying to <strong>#{replyTo.seq}</strong> ({replyTo.fromName})
						</span>
						<button
							type="button"
							className="rooms-reply-clear"
							aria-label="Clear reply target"
							title="Clear reply target"
							onClick={() => setReplyTo(null)}
						>
							<XIcon className="size-3" aria-hidden="true" />
						</button>
					</div>
				)}

				<textarea
					ref={inputRef}
					className="rooms-textarea"
					aria-label="Room message"
					placeholder={`Message room:${room.slug} (use @name or @all to wake live members)…`}
					value={body}
					onChange={(e) => setBody(e.currentTarget.value)}
					onKeyDown={(e) => {
						if ((e.metaKey || e.ctrlKey) && e.key === "Enter") {
							e.preventDefault();
							void sendMessage();
						}
					}}
					disabled={sending}
				/>

				{sendError && (
					<p className="ctrl-alert" role="alert">
						{sendError}
					</p>
				)}

				<div className="rooms-composer-foot">
					<label className="rooms-pin-check">
						<input
							type="checkbox"
							checked={pinOnSend}
							onChange={(e) => setPinOnSend(e.currentTarget.checked)}
							disabled={sending}
						/>
						<span>Pin as brief</span>
					</label>
					<span className="rooms-send-hint">⌘↵ to send</span>
					<button
						type="submit"
						className="ctrl-btn is-primary"
						title="Send message to room"
						disabled={sending || !body.trim()}
					>
						<SendIcon className="size-3.5" aria-hidden="true" />
						<span>{sending ? "Sending…" : "Send"}</span>
					</button>
				</div>
			</form>
		</div>
	);
}

function RoomModalBody({
	mode,
	agents,
	onClose,
	onCreated,
	mobile = false,
}: {
	mode: ModalMode;
	agents: AgentRow[];
	onClose: () => void;
	onCreated: (slug: string) => void;
	mobile?: boolean;
}) {
	const [title, setTitle] = useState("");
	const [slug, setSlug] = useState("");
	const [slugEdited, setSlugEdited] = useState(false);
	const [kind, setKind] = useState<RoomKind>("swarm");
	const [goal, setGoal] = useState("");
	const [selectedIds, setSelectedIds] = useState<string[]>([]);
	const [topic, setTopic] = useState("");
	const [question, setQuestion] = useState("");
	const [targetAgentId, setTargetAgentId] = useState("");
	const [advisorId, setAdvisorId] = useState("");
	const [submitting, setSubmitting] = useState(false);
	const [error, setError] = useState<string | null>(null);

	function toggleSelected(id: string) {
		setSelectedIds((prev) =>
			prev.includes(id) ? prev.filter((x) => x !== id) : [...prev, id],
		);
	}

	async function onSubmit(e: FormEvent) {
		e.preventDefault();
		if (submitting) return;
		setSubmitting(true);
		setError(null);
		try {
			if (mode === "create") {
				const finalSlug = (
					slugEdited ? slug : slug || slugifyTitle(title)
				).trim();
				if (!finalSlug) {
					setError("Room slug or title is required.");
					setSubmitting(false);
					return;
				}
				const res = await api.createRoom({
					slug: finalSlug,
					...(title.trim() ? { title: title.trim() } : {}),
					...(goal.trim() ? { goal: goal.trim() } : {}),
					kind,
					...(selectedIds.length
						? { members: selectedIds.map((id) => `agent:${id}`) }
						: {}),
				});
				showToast(`Created room:${res.room.slug}`);
				onCreated(res.room.slug);
				return;
			}
			if (mode === "committee") {
				if (!topic.trim()) {
					setError("Debate topic is required.");
					setSubmitting(false);
					return;
				}
				const res = await api.startCommittee({
					topic: topic.trim(),
					...(title.trim() ? { title: title.trim() } : {}),
					...(selectedIds.length
						? { agentIds: selectedIds.map((id) => `agent:${id}`) }
						: {}),
				});
				showToast(`Started committee room:${res.room.slug}`);
				onCreated(res.room.slug);
				return;
			}
			if (!question.trim()) {
				setError("Advisor question is required.");
				setSubmitting(false);
				return;
			}
			const res = await api.startAdvisor({
				question: question.trim(),
				...(targetAgentId ? { targetAgentId: `agent:${targetAgentId}` } : {}),
				...(advisorId ? { advisorId: `agent:${advisorId}` } : {}),
				...(title.trim() ? { title: title.trim() } : {}),
			});
			showToast(`Opened advisor room:${res.room.slug}`);
			onCreated(res.room.slug);
		} catch (err) {
			setError(errorText(err, "Request failed."));
		} finally {
			setSubmitting(false);
		}
	}

	return (
		<form
			className={`ctrl-form${mobile ? " ctrl-mobile" : ""}`}
			onSubmit={(e) => void onSubmit(e)}
		>
			{mode === "create" && (
				<>
					<div className="ctrl-field-row">
						<label className="ctrl-field">
							<span className="ctrl-label">Title</span>
							<input
								type="text"
								className="ctrl-input"
								placeholder="Auth Migration Swarm"
								value={title}
								onChange={(e) => {
									const v = e.currentTarget.value;
									setTitle(v);
									if (!slugEdited) setSlug(slugifyTitle(v));
								}}
							/>
						</label>
						<label className="ctrl-field">
							<span className="ctrl-label">Slug</span>
							<input
								type="text"
								className="ctrl-input is-mono"
								placeholder="auth-migration"
								value={slug}
								onChange={(e) => {
									setSlugEdited(true);
									setSlug(e.currentTarget.value);
								}}
								autoCapitalize="none"
								spellCheck={false}
							/>
						</label>
					</div>
					<label className="ctrl-field">
						<span className="ctrl-label">Kind</span>
						<select
							className="ctrl-select"
							value={kind}
							onChange={(e) => setKind(e.currentTarget.value as RoomKind)}
						>
							<option value="swarm">Swarm Board (mention-woken)</option>
							<option value="committee">Committee (read-only debate)</option>
							<option value="room">Bus Room (shared chat)</option>
						</select>
					</label>
					<label className="ctrl-field">
						<span className="ctrl-label">Shared goal (optional)</span>
						<textarea
							className="ctrl-textarea"
							placeholder="What outcome should this room coordinate?"
							value={goal}
							onChange={(e) => setGoal(e.currentTarget.value)}
						/>
					</label>
					{agents.length > 0 && (
						<div className="ctrl-field">
							<span className="ctrl-label">Initial members (optional)</span>
							<div className="rooms-modal-picks">
								{agents.slice(0, 12).map((a) => {
									const on = selectedIds.includes(a.id);
									return (
										<button
											key={a.id}
											type="button"
											className={`rooms-pick-chip${on ? " is-selected" : ""}`}
											aria-pressed={on}
											title={`${on ? "Deselect" : "Select"} ${a.name}`}
											onClick={() => toggleSelected(a.id)}
										>
											<AgentAvatar harness={a.harness} size="xs" />
											<span>{a.name}</span>
										</button>
									);
								})}
							</div>
						</div>
					)}
				</>
			)}

			{mode === "committee" && (
				<>
					<p className="ctrl-muted">
						Convene a read-only debate across contrasting harnesses. Members
						analyze tradeoffs without editing files.
					</p>
					<label className="ctrl-field">
						<span className="ctrl-label">Debate topic</span>
						<textarea
							className="ctrl-textarea"
							placeholder="Should we migrate session state to SQLite WAL or keep append-only logs?"
							value={topic}
							onChange={(e) => setTopic(e.currentTarget.value)}
							required
						/>
					</label>
					<label className="ctrl-field">
						<span className="ctrl-label">Room title (optional)</span>
						<input
							type="text"
							className="ctrl-input"
							placeholder="Committee: Storage Engine"
							value={title}
							onChange={(e) => setTitle(e.currentTarget.value)}
						/>
					</label>
					{agents.length > 0 && (
						<div className="ctrl-field">
							<span className="ctrl-label">
								Panel agents (leave empty to auto-pick contrasting harnesses)
							</span>
							<div className="rooms-modal-picks">
								{agents.slice(0, 12).map((a) => {
									const on = selectedIds.includes(a.id);
									return (
										<button
											key={a.id}
											type="button"
											className={`rooms-pick-chip${on ? " is-selected" : ""}`}
											aria-pressed={on}
											title={`${on ? "Remove" : "Include"} ${a.name} (${harnessName(a.harness)})`}
											onClick={() => toggleSelected(a.id)}
										>
											<AgentAvatar harness={a.harness} size="xs" />
											<span>
												{a.name} · {harnessName(a.harness)}
											</span>
										</button>
									);
								})}
							</div>
						</div>
					)}
				</>
			)}

			{mode === "advisor" && (
				<>
					<p className="ctrl-muted">
						Ask a contrasting harness advisor for a fast, read-only second
						opinion.
					</p>
					<label className="ctrl-field">
						<span className="ctrl-label">Question</span>
						<textarea
							className="ctrl-textarea"
							placeholder="Check this PR plan for concurrency hazards or missing rollback edges."
							value={question}
							onChange={(e) => setQuestion(e.currentTarget.value)}
							required
						/>
					</label>
					<div className="ctrl-field-row">
						<label className="ctrl-field">
							<span className="ctrl-label">Subject session (optional)</span>
							<select
								className="ctrl-select"
								value={targetAgentId}
								onChange={(e) => setTargetAgentId(e.currentTarget.value)}
							>
								<option value="">None</option>
								{agents.map((a) => (
									<option key={a.id} value={a.id}>
										{a.name} ({harnessName(a.harness)})
									</option>
								))}
							</select>
						</label>
						<label className="ctrl-field">
							<span className="ctrl-label">Advisor agent (optional)</span>
							<select
								className="ctrl-select"
								value={advisorId}
								onChange={(e) => setAdvisorId(e.currentTarget.value)}
							>
								<option value="">Auto-pick contrasting harness</option>
								{agents.map((a) => (
									<option key={a.id} value={a.id}>
										{a.name} ({harnessName(a.harness)})
									</option>
								))}
							</select>
						</label>
					</div>
				</>
			)}

			{error && (
				<p className="ctrl-alert" role="alert">
					{error}
				</p>
			)}

			<div className="ctrl-actions">
				<button
					type="button"
					className="ctrl-btn"
					title="Cancel"
					disabled={submitting}
					onClick={onClose}
				>
					Cancel
				</button>
				<button
					type="submit"
					className="ctrl-btn is-primary"
					title="Submit"
					disabled={submitting}
				>
					{submitting
						? "Starting…"
						: mode === "create"
							? "Create room"
							: mode === "committee"
								? "Start committee"
								: "Ask advisor"}
				</button>
			</div>
		</form>
	);
}

function modalTitle(mode: ModalMode): string {
	switch (mode) {
		case "create":
			return "New Room or Swarm Board";
		case "committee":
			return "Start Committee Debate";
		case "advisor":
			return "Ask Read-Only Advisor";
	}
}

export const RoomsDesktop = observer(function RoomsDesktop({
	arg,
	params,
}: PageProps) {
	const data = useRoomsData(arg, params, false);

	const openRoom = (slug: string) =>
		navigate({ view: "page", name: "rooms", arg: slug });

	return (
		<main className="rooms-page" aria-label="Rooms and Swarm Boards">
			<header className="rooms-head">
				<div className="rooms-head-top">
					<div className="rooms-head-id">
						<h1>Rooms &amp; Swarm Boards</h1>
						<span className="rooms-count-pill">
							{plural(data.filteredRooms.length, "room")}
						</span>
					</div>
					<div className="rooms-head-actions">
						<button
							type="button"
							className="ctrl-btn is-sm is-primary"
							title="Create a new room or swarm board"
							onClick={() => data.setModal("create")}
						>
							<PlusIcon className="size-3.5" aria-hidden="true" />
							<span>New Room</span>
						</button>
						<button
							type="button"
							className="ctrl-btn is-sm"
							title="Start a read-only committee debate"
							onClick={() => data.setModal("committee")}
						>
							<UsersIcon className="size-3.5" aria-hidden="true" />
							<span>Committee</span>
						</button>
						<button
							type="button"
							className="ctrl-btn is-sm"
							title="Ask a contrasting harness advisor"
							onClick={() => data.setModal("advisor")}
						>
							<EyeIcon className="size-3.5" aria-hidden="true" />
							<span>Advisor</span>
						</button>
						<button
							type="button"
							className="ctrl-btn is-sm"
							title="Open Flight Deck (Lanes, Schedules & Workflows)"
							onClick={() => navigate({ view: "page", name: "flightdeck" })}
						>
							<span>Flight Deck</span>
						</button>
					</div>
				</div>
				<RoomFilterBar
					kindFilter={data.kindFilter}
					setKindFilter={data.setKindFilter}
					showArchived={data.showArchived}
					setShowArchived={data.setShowArchived}
				/>
			</header>

			<div className="rooms-split">
				<section className="rooms-list-pane" aria-label="Rooms list">
					{data.loadingRooms && data.rooms.length === 0 ? (
						<div className="rooms-status" role="status">
							Loading rooms…
						</div>
					) : data.roomsError ? (
						<p className="ctrl-alert" role="alert">
							{data.roomsError}
						</p>
					) : data.filteredRooms.length === 0 ? (
						<div className="rooms-empty-list">
							<p>No rooms match this filter.</p>
							<button
								type="button"
								className="ctrl-btn is-sm"
								title="Create a room"
								onClick={() => data.setModal("create")}
							>
								<SparklesIcon className="size-3.5" aria-hidden="true" />
								<span>New Room</span>
							</button>
						</div>
					) : (
						<div className="rooms-list">
							{data.filteredRooms.map((r) => (
								<RoomListItem
									key={r.slug}
									room={r}
									selected={r.slug === data.activeSlug}
									onOpen={openRoom}
								/>
							))}
						</div>
					)}
				</section>

				<section className="rooms-detail-pane" aria-label="Selected room">
					{!data.activeSlug ? (
						<div className="rooms-empty-detail">
							<MessagesSquareIcon className="size-8" aria-hidden="true" />
							<h2>Select a room or start a swarm board</h2>
							<p>
								Coordinate multi-agent tasks with pinned briefs, live @mentions,
								committees, and advisors.
							</p>
						</div>
					) : data.loadingDetail && !data.detail ? (
						<div className="rooms-status" role="status">
							Loading room:{data.activeSlug}…
						</div>
					) : data.detailError ? (
						<p className="ctrl-alert" role="alert">
							{data.detailError}
						</p>
					) : data.detail ? (
						<RoomWorkspace
							detail={data.detail}
							agents={data.agents}
							onRefresh={data.refreshNow}
						/>
					) : null}
				</section>
			</div>

			{data.modal && (
				<Layer
					title={modalTitle(data.modal)}
					onClose={data.closeModal}
					className="ctrl-layer"
					initialFocus={() => {}}
				>
					<div className="ctrl-scroll">
						<RoomModalBody
							mode={data.modal}
							agents={data.agents}
							onClose={data.closeModal}
							onCreated={(slug) => {
								data.closeModal();
								void data.refreshNow(slug);
								openRoom(slug);
							}}
						/>
					</div>
				</Layer>
			)}
		</main>
	);
});

export const RoomsPhone = observer(function RoomsPhone({
	arg,
	params,
}: PageProps) {
	const data = useRoomsData(arg, params, true);
	const [archiving, setArchiving] = useState(false);

	const openRoom = (slug: string) =>
		navigate({ view: "page", name: "rooms", arg: slug });

	const detailRoom = data.detail?.room;

	async function togglePhoneArchive() {
		if (!detailRoom || archiving) return;
		setArchiving(true);
		try {
			await api.archiveRoom(detailRoom.slug, !detailRoom.archived);
			showToast(
				detailRoom.archived
					? `Restored room:${detailRoom.slug}`
					: `Archived room:${detailRoom.slug}`,
			);
			await data.refreshNow(detailRoom.slug);
		} catch (err) {
			showToast(errorText(err, "Could not update archive status."), "warn");
		} finally {
			setArchiving(false);
		}
	}

	if (arg) {
		return (
			<PageShell
				title={detailRoom?.title ?? arg}
				subtitle={`room:${arg}`}
				route={{ view: "page", name: "rooms", arg }}
				large={false}
				scrollY={false}
				className="rooms-phone-detail"
				testId="rooms-detail-phone"
				end={
					detailRoom ? (
						<IonButton
							aria-label={detailRoom.archived ? "Restore room" : "Archive room"}
							title={detailRoom.archived ? "Restore room" : "Archive room"}
							disabled={archiving}
							onClick={() => void togglePhoneArchive()}
						>
							{detailRoom.archived ? (
								<ArrowUpRightIcon aria-hidden="true" />
							) : (
								<FolderIcon aria-hidden="true" />
							)}
						</IonButton>
					) : undefined
				}
			>
				{data.loadingDetail && !data.detail ? (
					<div className="rooms-status" role="status">
						Loading room:{arg}…
					</div>
				) : data.detailError ? (
					<div className="p-4">
						<p className="ctrl-alert" role="alert">
							{data.detailError}
						</p>
					</div>
				) : data.detail ? (
					<RoomWorkspace
						detail={data.detail}
						agents={data.agents}
						onRefresh={data.refreshNow}
						mobile
						showHeader={false}
					/>
				) : null}
			</PageShell>
		);
	}

	return (
		<>
			<PageShell
				title="Rooms"
				route={{ view: "page", name: "rooms" }}
				className="rooms-phone-list"
				testId="rooms-list-phone"
				end={
					<IonButton
						aria-label="New Room"
						title="Create new room"
						onClick={() => data.setModal("create")}
					>
						<PlusIcon aria-hidden="true" />
					</IonButton>
				}
			>
				<div className="rooms-phone-body">
					<div className="rooms-phone-actions">
						<button
							type="button"
							className="ctrl-btn is-sm is-primary"
							title="Create a new room or swarm board"
							onClick={() => data.setModal("create")}
						>
							<PlusIcon className="size-3.5" aria-hidden="true" />
							<span>New</span>
						</button>
						<button
							type="button"
							className="ctrl-btn is-sm"
							title="Start a read-only committee debate"
							onClick={() => data.setModal("committee")}
						>
							<UsersIcon className="size-3.5" aria-hidden="true" />
							<span>Committee</span>
						</button>
						<button
							type="button"
							className="ctrl-btn is-sm"
							title="Ask a contrasting harness advisor"
							onClick={() => data.setModal("advisor")}
						>
							<EyeIcon className="size-3.5" aria-hidden="true" />
							<span>Advisor</span>
						</button>
						<button
							type="button"
							className="ctrl-btn is-sm"
							title="Open Flight Deck (Lanes, Schedules & Workflows)"
							onClick={() => navigate({ view: "page", name: "flightdeck" })}
						>
							<span>Flight Deck</span>
						</button>
					</div>

					<RoomFilterBar
						kindFilter={data.kindFilter}
						setKindFilter={data.setKindFilter}
						showArchived={data.showArchived}
						setShowArchived={data.setShowArchived}
						compact
					/>

					{data.loadingRooms && data.rooms.length === 0 ? (
						<div className="rooms-status" role="status">
							Loading rooms…
						</div>
					) : data.roomsError ? (
						<p className="ctrl-alert" role="alert">
							{data.roomsError}
						</p>
					) : data.filteredRooms.length === 0 ? (
						<div className="rooms-empty-list">
							<p>No rooms match this filter.</p>
						</div>
					) : (
						<div className="rooms-list">
							{data.filteredRooms.map((r) => (
								<RoomListItem
									key={r.slug}
									room={r}
									selected={false}
									onOpen={openRoom}
								/>
							))}
						</div>
					)}
				</div>
			</PageShell>

			{data.modal && (
				<SheetShell
					open
					onClose={data.closeModal}
					title={modalTitle(data.modal)}
					detents={[0, 0.85, 1]}
					initial={0.85}
					scrollBody
					testId={`rooms-${data.modal}-sheet`}
				>
					<div className="ctrl-sheet-pad">
						<RoomModalBody
							mode={data.modal}
							agents={data.agents}
							onClose={data.closeModal}
							onCreated={(slug) => {
								data.closeModal();
								void data.refreshNow(slug);
								openRoom(slug);
							}}
							mobile
						/>
					</div>
				</SheetShell>
			)}
		</>
	);
});

export default RoomsDesktop;
