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
	useEffect,
	useMemo,
	useRef,
	useState,
} from "react";
import { api, errorText } from "../../api/client.ts";
import "../control/control.css";
import "./rooms.css";
import type {
	AgentRow,
	RoomDetail,
	RoomMemberInfo,
	RoomMessageInfo,
	RoomRole,
	RoomSummary,
} from "../../api/types.ts";
import {
	AgentAvatar,
	ago,
	harnessName,
	plural,
	StatusDot,
} from "../../ds/index.ts";
import { fullDate } from "../../lib/format.ts";
import { navigate } from "../../lib/router.ts";
import { showToast } from "../../lib/store.ts";
import { FILTER_TABS, KIND_LABEL, type KindFilter, ROLES } from "./useRooms.ts";

async function runRoomOp(
	setBusy: (b: boolean) => void,
	fn: () => Promise<void>,
	fallbackError: string,
	onError: (msg: string) => void = (m) => showToast(m, "warn"),
) {
	setBusy(true);
	try {
		await fn();
	} catch (err) {
		onError(errorText(err, fallbackError));
	} finally {
		setBusy(false);
	}
}

export function RoomActionButtons({
	newLabel,
	onModal,
}: {
	newLabel: string;
	onModal: (m: "create" | "committee" | "advisor") => void;
}) {
	return (
		<>
			<button
				type="button"
				className="ds-btn is-sm is-primary"
				title="Create a new room or swarm board"
				onClick={() => onModal("create")}
			>
				<PlusIcon className="size-3.5" aria-hidden="true" />
				<span>{newLabel}</span>
			</button>
			<button
				type="button"
				className="ds-btn is-sm"
				title="Start a read-only committee debate"
				onClick={() => onModal("committee")}
			>
				<UsersIcon className="size-3.5" aria-hidden="true" />
				<span>Committee</span>
			</button>
			<button
				type="button"
				className="ds-btn is-sm"
				title="Ask a contrasting harness advisor"
				onClick={() => onModal("advisor")}
			>
				<EyeIcon className="size-3.5" aria-hidden="true" />
				<span>Advisor</span>
			</button>
			<button
				type="button"
				className="ds-btn is-sm"
				title="Open Flight Deck (Lanes, Schedules & Workflows)"
				onClick={() => navigate({ view: "page", name: "flightdeck" })}
			>
				<span>Flight Deck</span>
			</button>
		</>
	);
}

export function RoomListPane({
	loading,
	error,
	rooms,
	activeSlug,
	onOpen,
	onCreate,
}: {
	loading: boolean;
	error: string | null;
	rooms: RoomSummary[];
	activeSlug: string | null;
	onOpen: (slug: string) => void;
	onCreate?: () => void;
}) {
	if (loading && rooms.length === 0)
		return (
			<div
				className="flex flex-col items-center justify-center gap-2 p-6 text-center text-[var(--ds-text-2)]"
				role="status"
			>
				Loading rooms…
			</div>
		);
	if (error)
		return (
			<p className="ds-alert" role="alert">
				{error}
			</p>
		);
	if (rooms.length === 0)
		return (
			<div className="flex flex-col items-center justify-center gap-2 p-6 text-center text-[var(--ds-text-2)]">
				<p>No rooms match this filter.</p>
				{onCreate && (
					<button
						type="button"
						className="ds-btn is-sm"
						title="Create a room"
						onClick={onCreate}
					>
						<SparklesIcon className="size-3.5" aria-hidden="true" />
						<span>New Room</span>
					</button>
				)}
			</div>
		);
	return (
		<div className="rooms-list ds-stack gap-2">
			{rooms.map((r) => (
				<RoomListItem
					key={r.slug}
					room={r}
					selected={r.slug === activeSlug}
					onOpen={onOpen}
				/>
			))}
		</div>
	);
}

const MENTION_TOKEN_RE = /(@[a-zA-Z0-9._:@/-]{1,64})/g;

const KIND_TONE: Record<RoomSummary["kind"], string> = {
	swarm: "ds-tone-accent",
	committee: "ds-tone-peer",
	room: "ds-tone-primary",
};

function renderBodyWithMentions(body: string): ReactNode {
	const parts = body.split(MENTION_TOKEN_RE);
	return parts.map((part, idx) =>
		part.startsWith("@") && part.length > 1 ? (
			<span
				key={`${idx}-${part}`}
				className="rooms-mention inline-block rounded-[var(--ds-radius-xs)] bg-[var(--ds-primary-soft)] px-[5px] font-semibold text-[var(--ds-link)]"
			>
				{part}
			</span>
		) : (
			<Fragment key={idx}>{part}</Fragment>
		),
	);
}

export function RoomFilterBar({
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
		<div
			className={`flex items-center justify-between flex-wrap min-w-0 ${compact ? "gap-2" : "gap-3"}`}
		>
			<div
				className="inline-flex items-center flex-wrap gap-1 min-w-0"
				role="tablist"
				aria-label="Room kind filter"
			>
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
			<label className="inline-flex items-center gap-1.5 text-[length:var(--ds-text-secondary)] text-[var(--ds-text-2)] cursor-pointer select-none">
				<input
					type="checkbox"
					className="cursor-pointer accent-[var(--ds-primary)]"
					checked={showArchived}
					onChange={(e) => setShowArchived(e.currentTarget.checked)}
				/>
				<span>Show archived</span>
			</label>
		</div>
	);
}

export function RoomListItem({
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
			className={`rooms-item ds-card ds-stack gap-1 w-full p-3 text-left text-[var(--ds-text)] cursor-pointer ${selected ? "is-selected " : ""}${room.archived ? "is-archived opacity-[0.78]" : ""}`}
			aria-current={selected ? "page" : undefined}
			title={`Open room:${room.slug}`}
			data-room-slug={room.slug}
			onClick={() => onOpen(room.slug)}
		>
			<div className="flex items-center gap-1.5 flex-wrap min-w-0">
				<span className={`ds-pill h-5 px-[7px] ${KIND_TONE[room.kind]}`}>
					{KIND_LABEL[room.kind]}
				</span>
				{room.archived && (
					<span className="ds-pill h-5 px-[7px] bg-[var(--ds-idle-soft)] text-[var(--ds-text-2)]">
						Archived
					</span>
				)}
				<span
					className="ml-auto text-[length:var(--ds-text-caption)] text-[var(--ds-text-3)]"
					title={fullDate(room.updatedAt)}
				>
					{ago(room.updatedAt)}
				</span>
			</div>
			<div className="ds-ellipsis text-[length:var(--ds-text-body)] font-semibold text-[var(--ds-text)]">
				{room.title}
			</div>
			<div className="font-mono text-[length:var(--ds-text-caption)] text-[var(--ds-text-3)]">
				room:{room.slug}
			</div>
			{room.goal && (
				<div className="rooms-item-clamp text-[length:var(--ds-text-secondary)] text-[var(--ds-text-2)]">
					{room.goal}
				</div>
			)}
			{room.latestMessage && (
				<div className="rooms-item-clamp text-[length:var(--ds-text-secondary)] text-[var(--ds-text-2)]">
					<strong>{room.latestMessage.fromName}:</strong>{" "}
					{room.latestMessage.body}
				</div>
			)}
			<div className="flex items-center gap-[5px] flex-wrap text-[length:var(--ds-text-caption)] text-[var(--ds-text-3)]">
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
		setError(null);
		await runRoomOp(
			setBusy,
			async () => {
				await api.addRoomMember(room.slug, trimmed, role);
				setMemberSpec("");
				setAdding(false);
				showToast(`Added member to room:${room.slug}`);
				await onRefresh(room.slug);
			},
			"Could not add member.",
			setError,
		);
	}

	async function removeMember(m: RoomMemberInfo) {
		if (busy) return;
		await runRoomOp(
			setBusy,
			async () => {
				await api.removeRoomMember(room.slug, m.memberId);
				showToast(`Removed ${m.memberName}`);
				await onRefresh(room.slug);
			},
			"Could not remove member.",
		);
	}

	return (
		<div className="ds-stack gap-2">
			<div
				className="rooms-roster flex items-center gap-1.5 flex-wrap min-w-0"
				role="group"
				aria-label="Room roster"
			>
				{room.members.map((m) => (
					<span
						key={m.memberId}
						className="inline-flex items-center gap-[5px] h-7 pl-1 pr-2 box-border rounded-full bg-[var(--ds-surface-2)] border border-[var(--ds-border)] text-[length:var(--ds-text-caption)] text-[var(--ds-text)] max-w-full"
					>
						<AgentAvatar
							harness={m.harness ?? (m.role === "operator" ? "cli" : "other")}
							size="xs"
						/>
						{m.status && (
							<StatusDot state={m.status} live={m.status === "busy"} />
						)}
						<span className="font-medium ds-ellipsis">{m.memberName}</span>
						<span className="text-[var(--ds-text-3)] font-mono text-[11px]">
							{m.role}
						</span>
						{m.role !== "operator" && (
							<button
								type="button"
								className="ds-btn-reset inline-flex items-center justify-center w-[18px] h-[18px] p-0 rounded-full text-[var(--ds-text-3)] hover:enabled:bg-[var(--ds-control-hover)] hover:enabled:text-[var(--ds-danger-text)]"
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
					className="inline-flex items-center gap-1 h-7 px-2.5 box-border rounded-full border border-dashed border-[var(--ds-border-strong)] bg-transparent text-[var(--ds-text-2)] text-[length:var(--ds-text-caption)] font-medium cursor-pointer hover:bg-[var(--ds-surface-hover)] hover:text-[var(--ds-text)]"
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
				<div
					className={`ds-stack gap-2 px-3 py-2 rounded-[var(--ds-radius-md)] bg-[var(--ds-surface-2)] border border-[var(--ds-border-strong)]${mobile ? " is-mobile" : ""}`}
				>
					<form
						className="flex items-center gap-2 flex-wrap"
						onSubmit={(e) => {
							e.preventDefault();
							void addMember(memberSpec);
						}}
					>
						<input
							type="text"
							className="ds-input font-mono text-[length:var(--ds-text-code)] flex-1 min-w-[160px]"
							aria-label="Member address or selector"
							placeholder="agent:name or select:project=..."
							value={memberSpec}
							onChange={(e) => setMemberSpec(e.currentTarget.value)}
							disabled={busy}
						/>
						<select
							className="ds-input !w-auto min-w-[112px]"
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
							className="ds-btn is-sm is-primary"
							title="Add member to room"
							disabled={busy || !memberSpec.trim()}
						>
							Add
						</button>
						<button
							type="button"
							className="ds-btn is-sm"
							title="Close member picker"
							onClick={() => setAdding(false)}
						>
							Cancel
						</button>
					</form>
					{candidates.length > 0 && (
						<div className="flex items-center gap-1.5 flex-wrap">
							<span className="text-[length:var(--ds-text-caption)] text-[var(--ds-text-3)]">
								Live agents:
							</span>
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
						<p className="ds-alert" role="alert">
							{error}
						</p>
					)}
				</div>
			)}
		</div>
	);
}

export function RoomWorkspace({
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
		await runRoomOp(
			setSavingGoal,
			async () => {
				await api.createRoom({
					slug: room.slug,
					title: room.title,
					kind: room.kind,
					goal: next,
				});
				setEditingGoal(false);
				showToast(next ? "Updated room goal" : "Cleared room goal");
				await onRefresh(room.slug);
			},
			"Could not update goal.",
		);
	}

	async function toggleArchive() {
		if (archiving) return;
		await runRoomOp(
			setArchiving,
			async () => {
				await api.archiveRoom(room.slug, !room.archived);
				showToast(
					room.archived
						? `Restored room:${room.slug}`
						: `Archived room:${room.slug}`,
				);
				await onRefresh(room.slug);
			},
			"Could not update archive status.",
		);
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
		<div
			className={`rooms-workspace ds-stack h-full min-h-0${mobile ? " is-mobile" : ""}`}
		>
			<header
				className={`rooms-board-head flex-none ds-stack gap-2 border-b border-[var(--ds-border)] bg-[var(--ds-surface)] ${mobile ? "px-3 py-2" : "px-4 py-3"}`}
			>
				{showHeader && (
					<div className="flex items-center justify-between gap-2 flex-wrap min-w-0">
						<div className="ds-stack gap-0.5">
							<div className="flex items-center gap-2 flex-wrap min-w-0">
								<h2 className="m-0 text-[length:var(--ds-text-title3)] font-semibold text-[var(--ds-text)]">
									{room.title}
								</h2>
								<span
									className={`ds-pill h-5 px-[7px] ${KIND_TONE[room.kind]}`}
								>
									{KIND_LABEL[room.kind]}
								</span>
								{room.archived && (
									<span className="ds-pill h-5 px-[7px] bg-[var(--ds-idle-soft)] text-[var(--ds-text-2)]">
										Archived
									</span>
								)}
							</div>
							<span className="font-mono text-[length:var(--ds-text-caption)] text-[var(--ds-text-3)]">
								room:{room.slug}
							</span>
						</div>
						<div>
							<button
								type="button"
								className="ds-btn is-sm"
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

				<div className="rooms-goal-banner px-3 py-2 rounded-[var(--ds-radius-md)] bg-[var(--ds-surface-2)] border border-[var(--ds-border)] min-w-0">
					{editingGoal ? (
						<form
							className="flex items-center gap-2 flex-wrap"
							onSubmit={(e) => {
								e.preventDefault();
								void saveGoal(goalDraft.trim() || null);
							}}
						>
							<input
								type="text"
								className="ds-input flex-1 min-w-[180px]"
								aria-label="Room goal"
								placeholder="Shared goal shown on this swarm board..."
								value={goalDraft}
								onChange={(e) => setGoalDraft(e.currentTarget.value)}
								disabled={savingGoal}
							/>
							<button
								type="submit"
								className="ds-btn is-sm is-primary"
								title="Save goal"
								disabled={savingGoal}
							>
								Save
							</button>
							<button
								type="button"
								className="ds-btn is-sm"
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
						<div className="flex items-center justify-between gap-2 flex-wrap">
							<div className="flex items-baseline gap-2 min-w-0 flex-1 text-[length:var(--ds-text-secondary)] text-[var(--ds-text)] [overflow-wrap:anywhere]">
								<span className="flex-none text-[length:var(--ds-text-caption)] font-semibold uppercase tracking-[var(--ds-tracking-kicker)] text-[var(--ds-text-3)]">
									Goal
								</span>
								<span>
									{room.goal || "No shared goal set for this board yet."}
								</span>
							</div>
							<div className="flex items-center gap-2 flex-wrap">
								<button
									type="button"
									className="ds-btn is-sm"
									title="Edit room goal"
									onClick={() => setEditingGoal(true)}
								>
									{room.goal ? "Edit goal" : "Set goal"}
								</button>
								{room.goal && (
									<button
										type="button"
										className="ds-btn is-sm"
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
				<section
					className={`rooms-pinned-strip flex-none ds-stack gap-2 border-b border-[var(--ds-border)] bg-[var(--ds-surface-2)] ${mobile ? "px-3 py-2" : "px-4 py-2"}`}
					aria-label="Pinned briefs"
				>
					<button
						type="button"
						className="ds-btn-reset inline-flex items-center gap-1.5 self-start px-1 py-0.5 text-[var(--ds-accent-text)] text-[length:var(--ds-text-caption)] font-semibold"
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
						<div className="flex gap-2 overflow-x-auto pb-0.5">
							{pinned.map((p) => (
								<article
									key={p.id}
									className="flex-[0_0_min(320px,85%)] ds-stack gap-1 px-3 py-2 rounded-[var(--ds-radius-md)] bg-[var(--ds-surface)] border border-[var(--ds-border)]"
								>
									<div className="flex items-center gap-1.5 text-[length:var(--ds-text-caption)] text-[var(--ds-text-2)]">
										<span className="font-mono text-[var(--ds-text-3)]">
											#{p.seq}
										</span>
										<strong>{p.fromName}</strong>
										<span
											className="text-[var(--ds-text-3)]"
											title={fullDate(p.createdAt)}
										>
											{ago(p.createdAt)}
										</span>
										<button
											type="button"
											className="ml-auto px-[7px] py-0.5 rounded-[var(--ds-radius-sm)] border border-[var(--ds-control-border)] bg-[var(--ds-control)] text-[var(--ds-text)] text-[length:var(--ds-text-caption)] cursor-pointer"
											title="Unpin brief"
											disabled={pinBusyId === p.id}
											onClick={() => void togglePin(p)}
										>
											Unpin
										</button>
									</div>
									<p className="m-0 text-[length:var(--ds-text-secondary)] text-[var(--ds-text)] whitespace-pre-wrap [overflow-wrap:anywhere]">
										{renderBodyWithMentions(p.body)}
									</p>
								</article>
							))}
						</div>
					)}
				</section>
			)}

			<div
				className={`rooms-thread flex-1 overflow-y-auto ds-stack gap-2 min-h-0 ${mobile ? "p-3" : "px-4 py-3"}`}
				role="log"
				aria-label="Room messages"
			>
				{messages.length === 0 ? (
					<div className="flex flex-col items-center justify-center gap-2 p-6 text-center text-[var(--ds-text-2)]">
						<MessagesSquareIcon className="size-6" aria-hidden="true" />
						<p>No messages yet. Post a brief or @mention a member to begin.</p>
					</div>
				) : (
					messages.map((m) => {
						const parent = m.replyTo ? messageById.get(m.replyTo) : undefined;
						return (
							<article
								key={m.id}
								className={`rooms-msg ds-card ds-stack gap-1.5 p-3${m.pinned ? " is-pinned" : ""}${m.fromKind === "operator" ? " is-operator" : ""}`}
								data-seq={m.seq}
							>
								<header className="flex items-center gap-2 flex-wrap min-w-0">
									<AgentAvatar
										harness={
											m.fromHarness ??
											(m.fromKind === "operator" ? "cli" : "other")
										}
										size="sm"
									/>
									<span className="font-semibold text-[var(--ds-text)] text-[length:var(--ds-text-body)]">
										{m.fromName}
									</span>
									{m.fromKind === "operator" ? (
										<span className="ds-pill ds-tone-primary h-5 px-[7px] font-medium">
											Operator
										</span>
									) : m.fromHarness ? (
										<span className="ds-pill h-5 px-[7px] border border-[var(--ds-border)] bg-[var(--ds-surface-2)] text-[var(--ds-text-2)] font-medium">
											{harnessName(m.fromHarness)}
										</span>
									) : null}
									<span className="font-mono text-[length:var(--ds-text-caption)] text-[var(--ds-text-3)]">
										#{m.seq}
									</span>
									<span
										className="text-[length:var(--ds-text-caption)] text-[var(--ds-text-3)]"
										title={fullDate(m.createdAt)}
									>
										{ago(m.createdAt)}
									</span>
									<div className="ml-auto inline-flex items-center gap-1">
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
									<div className="text-[length:var(--ds-text-caption)] text-[var(--ds-text-3)] pl-2 border-l-2 border-[var(--ds-border-strong)]">
										Replying to{" "}
										{parent ? `#${parent.seq} (${parent.fromName})` : m.replyTo}
									</div>
								)}
								<div className="text-[length:var(--ds-text-body)] leading-[var(--ds-text-prose-lh)] text-[var(--ds-text)] whitespace-pre-wrap [overflow-wrap:anywhere]">
									{renderBodyWithMentions(m.body)}
								</div>
							</article>
						);
					})
				)}
				<div ref={threadEndRef} />
			</div>

			<form
				className={`rooms-composer flex-none ds-stack gap-2 border-t border-[var(--ds-border)] bg-[var(--ds-surface)] ${mobile ? "px-3 pt-2 pb-[calc(var(--ds-space-2)+var(--sab,0px))]" : "px-4 pt-3 pb-[calc(var(--ds-space-3)+var(--sab,0px))]"}`}
				onSubmit={(e) => void sendMessage(e)}
			>
				<div
					className="flex items-center gap-1.5 flex-wrap min-w-0"
					role="toolbar"
					aria-label="Quick mentions"
				>
					<button
						type="button"
						className="inline-flex items-center min-h-[26px] px-[9px] rounded-full border border-[var(--ds-control-border)] bg-[var(--ds-control)] text-[var(--ds-link)] font-mono text-[length:var(--ds-text-caption)] font-medium cursor-pointer hover:bg-[var(--ds-primary-soft)]"
						title="Insert @all mention"
						onClick={() => insertMention("@all")}
					>
						@all
					</button>
					{mentionTargets.map((m) => (
						<button
							key={m.memberId}
							type="button"
							className="inline-flex items-center min-h-[26px] px-[9px] rounded-full border border-[var(--ds-control-border)] bg-[var(--ds-control)] text-[var(--ds-link)] font-mono text-[length:var(--ds-text-caption)] font-medium cursor-pointer hover:bg-[var(--ds-primary-soft)]"
							title={`Insert @${m.memberName} mention`}
							onClick={() => insertMention(`@${m.memberName}`)}
						>
							@{m.memberName}
						</button>
					))}
				</div>

				{replyTo && (
					<div className="flex items-center justify-between gap-2 px-2.5 py-1 rounded-[var(--ds-radius-md)] bg-[var(--ds-surface-2)] border border-[var(--ds-border)] text-[length:var(--ds-text-caption)] text-[var(--ds-text-2)]">
						<span>
							Replying to <strong>#{replyTo.seq}</strong> ({replyTo.fromName})
						</span>
						<button
							type="button"
							className="ds-btn-reset inline-flex items-center justify-center w-[22px] h-[22px] rounded-full text-[var(--ds-text-2)]"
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
					className="ds-focus-ring w-full min-h-[68px] max-h-[180px] px-2.5 py-2 rounded-[var(--ds-radius-md)] border border-[var(--ds-control-border)] bg-[var(--ds-bg)] text-[var(--ds-text)] text-[length:var(--ds-text-body)] leading-[var(--ds-text-body-lh)] resize-y"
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
					<p className="ds-alert" role="alert">
						{sendError}
					</p>
				)}

				<div className="flex items-center gap-3 flex-wrap">
					<label className="inline-flex items-center gap-1.5 text-[length:var(--ds-text-secondary)] text-[var(--ds-text-2)] cursor-pointer">
						<input
							type="checkbox"
							className="cursor-pointer accent-[var(--ds-primary)]"
							checked={pinOnSend}
							onChange={(e) => setPinOnSend(e.currentTarget.checked)}
							disabled={sending}
						/>
						<span>Pin as brief</span>
					</label>
					<span className="ml-auto text-[length:var(--ds-text-caption)] text-[var(--ds-text-3)]">
						⌘↵ to send
					</span>
					<button
						type="submit"
						className="ds-btn is-primary"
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
