import {
	ArchiveIcon,
	ArrowUpRightIcon,
	ChevronDownIcon,
	ChevronRightIcon,
	EyeIcon,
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
	useLayoutEffect,
	useMemo,
	useRef,
	useState,
} from "react";
import { api } from "../../api/client.ts";
import { ContentSkeleton } from "../../ds/ui/ContentSkeleton.tsx";
import { keyCombo } from "../../ds/ui/kbd.tsx";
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
	apiErrorText,
	confirmAction,
	EmptyState,
	ErrorState,
	harnessName,
	plural,
	Select,
	StatusDot,
} from "../../ds/index.ts";
import { fullDate, sentence } from "../../lib/format.ts";
import { navigate } from "../../lib/router.ts";
import { can, showToast } from "../../lib/store.ts";
import { saveGroupGoal, setGroupArchived } from "./roomActions.ts";
import { FILTER_TABS, KIND_LABEL, type KindFilter, ROLES } from "./useRooms.ts";

async function runRoomOp(
	setBusy: (b: boolean) => void,
	fn: () => Promise<void>,
	// Completes "Couldn't …".
	what: string,
	onError: (msg: string) => void = (m) => showToast(m, "warn"),
) {
	setBusy(true);
	try {
		await fn();
	} catch (err) {
		onError(apiErrorText(err, what));
	} finally {
		setBusy(false);
	}
}

export function RoomActionButtons({
	newLabel,
	onModal,
}: {
	newLabel?: string;
	onModal: (m: "create" | "committee" | "advisor") => void;
}) {
	const items = [
		["create", PlusIcon, newLabel, "Start a group conversation", "is-primary"],
		["advisor", EyeIcon, "Request review", "Ask one reviewer or a panel", ""],
	] as const;
	return (
		<>
			{items
				.filter(([mode]) => mode !== "create" || newLabel)
				.map(([mode, Icon, label, title, extra]) => (
					<button
						key={mode}
						type="button"
						className={`ds-btn is-sm ${extra}`.trim()}
						title={title}
						onClick={() => onModal(mode)}
					>
						<Icon className="size-3.5" aria-hidden="true" />
						<span>{label}</span>
					</button>
				))}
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
	onRetry,
	filtered = false,
	onShowAll,
}: {
	loading: boolean;
	error: unknown;
	rooms: RoomSummary[];
	activeSlug: string | null;
	onOpen: (slug: string) => void;
	onCreate?: () => void;
	onRetry?: () => unknown;
	/** The filter hides every group; the list itself is not empty. */
	filtered?: boolean;
	onShowAll?: () => void;
}) {
	if (loading && !rooms.length)
		return (
			<ContentSkeleton
				label="Loading groups"
				className="rooms-list ds-stack gap-2"
				rowClass="ds-card ds-stack gap-1 w-full p-3"
			/>
		);
	if (error)
		return <ErrorState what="load groups" error={error} onRetry={onRetry} />;
	if (!rooms.length)
		return filtered ? (
			<EmptyState
				text="No groups match this filter."
				action={onShowAll && { label: "Show all", onClick: onShowAll }}
			/>
		) : (
			<EmptyState
				icon={<SparklesIcon />}
				text="No groups yet. A group lets several agents share messages and tasks."
				action={onCreate && { label: "New group", onClick: onCreate }}
			/>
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

const MENTION_RE = /(@[a-zA-Z0-9._:@/-]{1,64})/g;
const KIND_TONE: Record<RoomSummary["kind"], string> = {
	swarm: "ds-tone-caution",
	committee: "ds-tone-peer",
	room: "ds-tone-primary",
};

/** The unsent message of each group, for the time that the page is open. */
const unsent = new Map<string, string>();

function renderMentions(body: string): ReactNode {
	return body.split(MENTION_RE).map((part, idx) =>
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

const RoomKindBadges = ({
	kind,
	archived,
}: {
	kind: RoomSummary["kind"];
	archived?: boolean;
}) => (
	<>
		<span className={`ds-pill h-5 px-[7px] ${KIND_TONE[kind]}`}>
			{KIND_LABEL[kind]}
		</span>
		{archived && (
			<span className="ds-pill h-5 px-[7px] bg-[var(--ds-idle-soft)] text-[var(--ds-text-2)]">
				Archived
			</span>
		)}
	</>
);

const Timestamp = ({
	ts,
	className = "",
}: {
	ts: number;
	className?: string;
}) => (
	<span
		className={`text-[length:var(--ds-text-caption)] text-[var(--ds-text-3)] ${className}`.trim()}
		title={fullDate(ts)}
	>
		{sentence(ago(ts))}
	</span>
);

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
			className={`rooms-filters flex items-center justify-between flex-wrap min-w-0 ${compact ? "gap-2" : "gap-3"}`}
		>
			<div
				className="inline-flex items-center flex-wrap gap-1 min-w-0"
				role="tablist"
				aria-label="Group filter"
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
							aria-label={t.label}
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
			title={`Open ${room.title}`}
			data-room-slug={room.slug}
			onClick={() => onOpen(room.slug)}
		>
			<div className="flex items-center gap-1.5 flex-wrap min-w-0">
				<RoomKindBadges kind={room.kind} archived={room.archived} />
				<Timestamp ts={room.updatedAt} className="ml-auto" />
			</div>
			<div className="rooms-name">{room.title}</div>
			{room.latestMessage ? (
				<div className="rooms-item-clamp text-[length:var(--ds-text-secondary)] text-[var(--ds-text-2)]">
					<strong>{room.latestMessage.fromName}:</strong>{" "}
					{room.latestMessage.body}
				</div>
			) : (
				<div className="rooms-item-clamp ds-muted">
					{room.goal || "No messages yet"}
				</div>
			)}
			<div className="rooms-counts flex items-center gap-[5px] flex-wrap text-[length:var(--ds-text-caption)] text-[var(--ds-text-3)]">
				<UsersIcon aria-hidden="true" />
				<span>{plural(room.memberCount, "member")}</span>
				<MessagesSquareIcon aria-hidden="true" />
				<span>{plural(room.messageCount, "message")}</span>
				{room.pinnedCount > 0 && (
					<>
						<PinIcon aria-hidden="true" />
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
		() => agents.filter((a) => !memberIds.has(a.id)),
		[agents, memberIds],
	);

	const addMember = (spec: string) => {
		const trimmed = spec.trim();
		if (!trimmed || busy) return;
		setError(null);
		return runRoomOp(
			setBusy,
			async () => {
				await api.addRoomMember(room.slug, trimmed, role);
				setMemberSpec("");
				setAdding(false);
				showToast(`Added a member to ${room.title}`);
				await onRefresh(room.slug);
			},
			"add the member",
			setError,
		);
	};

	async function removeMember(m: RoomMemberInfo) {
		if (busy) return;
		if (
			!(await confirmAction({
				title: `Remove ${m.memberName} from “${room.title}”?`,
				body: "They stop getting this group's messages.",
				confirmLabel: "Remove member",
				destructive: true,
			}))
		)
			return;
		await runRoomOp(
			setBusy,
			async () => {
				await api.removeRoomMember(room.slug, m.memberId);
				showToast(`Removed ${m.memberName}`);
				await onRefresh(room.slug);
			},
			"remove the member",
		);
	}

	return (
		<div className="ds-stack gap-2">
			<div
				className="rooms-roster flex items-center gap-1.5 flex-wrap min-w-0"
				role="group"
				aria-label="Group members"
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
						<span className="flex-none text-[var(--ds-text-3)]">
							{sentence(m.role)}
						</span>
						{m.role !== "operator" && (
							<button
								type="button"
								className="rooms-remove ds-btn-reset inline-flex flex-none items-center justify-center w-[18px] h-[18px] p-0 rounded-full text-[var(--ds-text-3)] hover:enabled:bg-[var(--ds-control-hover)] hover:enabled:text-[var(--ds-danger-text)]"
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
					title="Add a member to this group"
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
					{candidates.length ? (
						<form
							className="flex items-center gap-2 flex-wrap min-w-0"
							onSubmit={(e) => {
								e.preventDefault();
								void addMember(memberSpec);
							}}
						>
							<Select
								wrapClassName="flex-[1_1_10rem]"
								aria-label="Agent to add"
								value={memberSpec}
								onChange={(e) => setMemberSpec(e.currentTarget.value)}
								disabled={busy}
								required
							>
								<option value="">Choose an agent</option>
								{candidates.map((a) => (
									<option key={a.id} value={`agent:${a.id}`}>
										{a.name} ({harnessName(a.harness)}) · {a.machine}
									</option>
								))}
							</Select>
							<Select
								wrapClassName="flex-[0_1_9rem]"
								aria-label="Member role"
								value={role}
								onChange={(e) => setRole(e.currentTarget.value as RoomRole)}
								disabled={busy}
								options={ROLES.map((r) => ({ value: r, label: sentence(r) }))}
							/>
							<button
								type="submit"
								className="ds-btn is-sm is-primary"
								title="Add the member to this group"
								disabled={busy || !memberSpec}
							>
								Add
							</button>
							<button
								type="button"
								className="ds-btn is-sm"
								title="Close the member picker"
								onClick={() => setAdding(false)}
							>
								Cancel
							</button>
						</form>
					) : (
						<div className="flex items-center justify-between gap-2 flex-wrap min-w-0">
							<span className="ds-muted">
								No other agents to add right now.
							</span>
							<button
								type="button"
								className="ds-btn is-sm"
								onClick={() => setAdding(false)}
							>
								Close
							</button>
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
	editGoalRequest = 0,
}: {
	detail: RoomDetail;
	agents: AgentRow[];
	onRefresh: (slug?: string) => Promise<void>;
	mobile?: boolean;
	showHeader?: boolean;
	/** Raise it to open the goal editor from outside (the phone menu). */
	editGoalRequest?: number;
}) {
	const { room, messages, pinned } = detail;
	const [editingGoal, setEditingGoal] = useState(false);
	const [goalDraft, setGoalDraft] = useState(room.goal ?? "");
	const [savingGoal, setSavingGoal] = useState(false);
	const [goalOpen, setGoalOpen] = useState(false);
	const [goalLong, setGoalLong] = useState(false);
	const goalRef = useRef<HTMLSpanElement | null>(null);
	const [pinnedOpen, setPinnedOpen] = useState(true);
	const [body, setBody] = useState(() => unsent.get(room.slug) ?? "");
	const [pinOnSend, setPinOnSend] = useState(false);
	const [replyTo, setReplyTo] = useState<RoomMessageInfo | null>(null);
	const [sending, setSending] = useState(false);
	useEffect(() => {
		unsent.set(room.slug, sending ? "" : body);
	}, [room.slug, body, sending]);
	const [sendError, setSendError] = useState<string | null>(null);
	const [archiving, setArchiving] = useState(false);
	const [pinBusyId, setPinBusyId] = useState<string | null>(null);
	const inputRef = useRef<HTMLTextAreaElement | null>(null);
	const scrollRef = useRef<HTMLDivElement | null>(null);
	const following = useRef(true);
	const openedSlug = useRef<string | null>(null);
	const latest = messages.at(-1)?.id;
	const lastMessage = useRef(latest);

	useEffect(() => {
		if (!editingGoal) setGoalDraft(room.goal ?? "");
	}, [room.goal, editingGoal]);
	useEffect(() => setGoalOpen(false), [room.goal]);

	const goalRequest = useRef(editGoalRequest);
	useEffect(() => {
		// A request for the group before this one does not count.
		if (editGoalRequest !== goalRequest.current) {
			goalRequest.current = editGoalRequest;
			setEditingGoal(true);
			if (scrollRef.current) scrollRef.current.scrollTop = 0;
		}
	}, [editGoalRequest]);

	// The goal shows on one line. "Show more" appears only when it is cut.
	useLayoutEffect(() => {
		const el = goalRef.current;
		if (!el || goalOpen) return;
		const measure = () => setGoalLong(el.scrollWidth > el.clientWidth + 1);
		measure();
		if (typeof ResizeObserver === "undefined") return;
		const ro = new ResizeObserver(measure);
		ro.observe(el);
		return () => ro.disconnect();
	}, [room.goal, goalOpen, editingGoal]);

	// A group opens at its latest message, and follows new ones while the
	// reader stays at the bottom.
	useLayoutEffect(() => {
		const el = scrollRef.current;
		if (!el) return;
		const toEnd = () => {
			el.scrollTop = el.scrollHeight;
		};
		if (openedSlug.current !== room.slug) {
			openedSlug.current = room.slug;
			lastMessage.current = latest;
			following.current = true;
			setReplyTo(null);
			setSendError(null);
			toEnd();
			return;
		}
		if (latest !== lastMessage.current && following.current) toEnd();
		lastMessage.current = latest;
	}, [room.slug, latest]);

	// The phone page can get its height after the first layout, and the
	// composer can grow: stay at the end while the reader is there.
	useEffect(() => {
		const el = scrollRef.current;
		if (!el || typeof ResizeObserver === "undefined") return;
		const ro = new ResizeObserver(() => {
			if (following.current) el.scrollTop = el.scrollHeight;
		});
		ro.observe(el);
		return () => ro.disconnect();
	}, []);

	const messageById = useMemo(
		() => new Map(messages.map((m) => [m.id, m])),
		[messages],
	);
	const mentionTargets = useMemo(() => {
		const seen = new Set<string>();
		return room.members.filter((m) => {
			if (m.role === "operator") return false;
			const k = m.memberName.toLowerCase();
			if (seen.has(k)) return false;
			seen.add(k);
			return true;
		});
	}, [room.members]);

	function insertMention(token: string) {
		setBody(
			(prev) =>
				`${prev}${prev.length && !/\s$/.test(prev) ? " " : ""}${token} `,
		);
		inputRef.current?.focus();
	}

	async function saveGoal(next: string | null) {
		if (savingGoal) return;
		setSavingGoal(true);
		try {
			if (await saveGroupGoal(room, next, onRefresh)) setEditingGoal(false);
		} finally {
			setSavingGoal(false);
		}
	}

	async function toggleArchive() {
		if (archiving) return;
		setArchiving(true);
		try {
			await setGroupArchived(room, onRefresh);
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
			showToast(apiErrorText(err, "update the pin"), "warn");
		} finally {
			setPinBusyId(null);
		}
	}

	async function sendMessage(e?: FormEvent) {
		e?.preventDefault();
		const trimmed = body.trim();
		if (!trimmed || sending) return;
		setSending(true);
		following.current = true;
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
			// The user can be in another group now: keep the text for this one.
			if (!unsent.get(room.slug)) unsent.set(room.slug, body);
			setSendError(apiErrorText(err, "send the message"));
		} finally {
			setSending(false);
		}
	}

	const roster = (
		<MemberRoster
			room={room}
			agents={agents}
			onRefresh={onRefresh}
			mobile={mobile}
		/>
	);
	const mentionBtnCls =
		"rooms-mention-btn inline-flex items-center min-w-0 max-w-full min-h-[26px] px-[9px] rounded-full border border-[var(--ds-control-border)] bg-[var(--ds-control)] text-[var(--ds-link)] text-[length:var(--ds-text-caption)] font-medium cursor-pointer hover:bg-[var(--ds-primary-soft)]";

	return (
		<div
			className={`rooms-workspace ds-stack h-full min-h-0 min-w-0${mobile ? " is-mobile" : ""}`}
		>
			<div
				className="rooms-scroll min-h-0 min-w-0 flex-1 overflow-y-auto overflow-x-hidden overscroll-y-contain"
				ref={scrollRef}
				onScroll={({ currentTarget: el }) => {
					following.current =
						el.scrollHeight - el.clientHeight - el.scrollTop < 40;
				}}
			>
				<header
					className={`rooms-board-head flex-none ds-stack gap-2 border-b border-[var(--ds-border)] bg-[var(--ds-surface)] ${mobile ? "px-3 py-2" : "px-4 py-3"}`}
				>
					{showHeader && (
						<div className="flex items-center justify-between gap-2 flex-wrap min-w-0">
							<div className="flex items-center gap-2 flex-wrap min-w-0 flex-[1_1_12rem]">
								<h2 className="m-0 min-w-0 text-[length:var(--ds-text-title3)] font-semibold text-[var(--ds-text)] [overflow-wrap:anywhere]">
									{room.title}
								</h2>
								<RoomKindBadges kind={room.kind} archived={room.archived} />
							</div>
							<button
								type="button"
								className="ds-btn is-sm"
								disabled={archiving}
								title={room.archived ? "Restore group" : "Archive group"}
								onClick={() => void toggleArchive()}
							>
								{room.archived ? (
									<ArrowUpRightIcon className="size-3.5" aria-hidden="true" />
								) : (
									<ArchiveIcon className="size-3.5" aria-hidden="true" />
								)}
								<span>{room.archived ? "Restore" : "Archive"}</span>
							</button>
						</div>
					)}

					<div className="rooms-goal-banner px-3 py-2 rounded-[var(--ds-radius-md)] bg-[var(--ds-surface-2)] border border-[var(--ds-border)] min-w-0">
						{editingGoal ? (
							<form
								className="flex items-center gap-2 flex-wrap min-w-0"
								onSubmit={(e) => {
									e.preventDefault();
									void saveGoal(goalDraft.trim() || null);
								}}
							>
								<input
									type="text"
									className="ds-input flex-[1_1_10rem] min-w-0"
									aria-label="Group goal"
									placeholder="What should this group accomplish?"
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
							<div
								className={`rooms-goal-row flex items-center gap-2 min-w-0${goalOpen ? " flex-wrap justify-end" : ""}`}
							>
								<div
									className={`rooms-goal-text flex items-baseline gap-2 min-w-0 text-[length:var(--ds-text-secondary)] text-[var(--ds-text)] ${goalOpen ? "is-open basis-full" : "flex-1"}`}
								>
									<span className="flex-none text-[length:var(--ds-text-caption)] font-semibold uppercase tracking-[var(--ds-tracking-kicker)] text-[var(--ds-text-3)]">
										Goal
									</span>
									<span
										ref={goalRef}
										id={`goal-${room.slug}`}
										className={
											goalOpen
												? "min-w-0 whitespace-pre-wrap [overflow-wrap:anywhere]"
												: "min-w-0 truncate"
										}
									>
										{room.goal || "No shared goal yet."}
									</span>
								</div>
								<div className="rooms-goal-acts flex flex-none items-center gap-2">
									{room.goal && (goalLong || goalOpen) && (
										<button
											type="button"
											className="ds-btn is-sm"
											aria-expanded={goalOpen}
											aria-controls={`goal-${room.slug}`}
											onClick={() => setGoalOpen((v) => !v)}
										>
											{goalOpen ? "Show less" : "Show more"}
										</button>
									)}
									{!room.archived && (!mobile || !room.goal) && (
										<button
											type="button"
											className="ds-btn is-sm"
											title={
												room.goal ? "Edit the group goal" : "Set a group goal"
											}
											onClick={() => setEditingGoal(true)}
										>
											{room.goal ? "Edit goal" : "Set goal"}
										</button>
									)}
									{!room.archived && !mobile && room.goal && (
										<button
											type="button"
											className="ds-btn is-sm"
											title="Clear the group goal"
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

					{mobile ? (
						<div className="rooms-tools">
							<details key={room.slug}>
								<summary>
									<span className="rooms-faces" aria-hidden="true">
										{room.members.slice(0, 4).map((m) => (
											<AgentAvatar
												key={m.memberId}
												harness={m.harness ?? "cli"}
												size="xs"
											/>
										))}
									</span>
									{plural(room.members.length, "member")}
									<ChevronDownIcon aria-hidden="true" />
								</summary>
								{roster}
							</details>
							{latest && (
								<button
									type="button"
									className="ds-btn-reset"
									onClick={() => {
										const el = scrollRef.current;
										if (el) el.scrollTop = el.scrollHeight;
									}}
								>
									Latest <ChevronDownIcon aria-hidden="true" />
								</button>
							)}
						</div>
					) : (
						roster
					)}
				</header>

				{pinned.length > 0 && (
					<section
						className={`rooms-pinned-strip flex-none ds-stack gap-2 border-b border-[var(--ds-border)] bg-[var(--ds-surface-2)] ${mobile ? "px-3 py-2" : "px-4 py-2"}`}
						aria-label="Pinned briefs"
					>
						<button
							type="button"
							className="ds-btn-reset inline-flex items-center gap-1.5 self-start px-1 py-0.5 text-[var(--ds-text-2)] text-[length:var(--ds-text-caption)] font-semibold"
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
							<div className="rooms-pinned-list grid gap-2 min-w-0">
								{pinned.map((p) => (
									<article
										key={p.id}
										className="ds-stack gap-1 min-w-0 px-3 py-2 rounded-[var(--ds-radius-md)] bg-[var(--ds-surface)] border border-[var(--ds-border)]"
									>
										<div className="flex items-center gap-1.5 flex-wrap min-w-0 text-[length:var(--ds-text-caption)] text-[var(--ds-text-2)]">
											<span className="ds-num text-[var(--ds-text-3)]">
												#{p.seq}
											</span>
											<strong className="min-w-0 [overflow-wrap:anywhere]">
												{p.fromName}
											</strong>
											<Timestamp ts={p.createdAt} />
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
											{renderMentions(p.body)}
										</p>
									</article>
								))}
							</div>
						)}
					</section>
				)}

				<div
					className={`rooms-thread ds-stack gap-2 min-w-0 ${mobile ? "p-3" : "px-4 py-3"}`}
					role="log"
					aria-label="Group messages"
				>
					{!messages.length ? (
						<div className="flex flex-col items-center justify-center gap-2 p-6 text-center text-[var(--ds-text-2)]">
							<MessagesSquareIcon className="size-6" aria-hidden="true" />
							<p>Post a brief or @mention a member to begin.</p>
						</div>
					) : (
						messages.map((m) => {
							const parent = m.replyTo ? messageById.get(m.replyTo) : undefined;
							return (
								<article
									key={m.id}
									className={`rooms-msg ds-card ds-stack gap-1.5 min-w-0 p-3${m.pinned ? " is-pinned" : ""}${m.fromKind === "operator" ? " is-operator" : ""}`}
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
										<span className="min-w-0 font-semibold text-[var(--ds-text)] text-[length:var(--ds-text-body)] [overflow-wrap:anywhere]">
											{m.fromName}
										</span>
										{m.fromKind === "operator" ? (
											<span className="ds-pill ds-tone-primary h-5 px-[7px] font-medium">
												Operator
											</span>
										) : (
											m.fromHarness && (
												<span className="ds-pill h-5 px-[7px] border border-[var(--ds-border)] bg-[var(--ds-surface-2)] text-[var(--ds-text-2)] font-medium">
													{harnessName(m.fromHarness)}
												</span>
											)
										)}
										<span className="ds-num text-[length:var(--ds-text-caption)] text-[var(--ds-text-3)]">
											#{m.seq}
										</span>
										<Timestamp ts={m.createdAt} />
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
											{parent
												? `#${parent.seq} (${parent.fromName})`
												: "an earlier message"}
										</div>
									)}
									<div className="text-[length:var(--ds-text-body)] leading-[var(--ds-text-prose-lh)] text-[var(--ds-text)] whitespace-pre-wrap [overflow-wrap:anywhere]">
										{renderMentions(m.body)}
									</div>
								</article>
							);
						})
					)}
				</div>
			</div>

			<form
				className={`rooms-composer flex-none min-w-0 max-h-[60%] overflow-y-auto overflow-x-hidden ds-stack gap-2 border-t border-[var(--ds-border)] bg-[var(--ds-surface)] ${mobile ? "px-3 pt-2 pb-[calc(var(--ds-space-2)+var(--sab,0px))]" : "px-4 pt-3 pb-[calc(var(--ds-space-3)+var(--sab,0px))]"}`}
				onSubmit={(e) => void sendMessage(e)}
			>
				<div className="ds-row justify-between flex-wrap gap-2 min-w-0">
					<span className="ds-muted min-w-0 text-[length:var(--ds-text-caption)]">
						{room.kind === "swarm"
							? "Shared group · Only mentions wake agents"
							: "Group members · Mention specific agents or notify all"}
					</span>
					{can("lanes") && (
						<button
							type="button"
							className="ds-btn is-sm"
							onClick={() =>
								navigate({
									view: "page",
									name: "flightdeck",
									params: { group: room.slug },
								})
							}
						>
							Tasks
						</button>
					)}
				</div>
				<div
					className="rooms-mentions flex items-center gap-1.5 flex-wrap flex-none min-w-0 overflow-y-auto"
					role="toolbar"
					aria-label="Quick mentions"
				>
					<button
						type="button"
						className={mentionBtnCls}
						title="Insert @all mention"
						onClick={() => insertMention("@all")}
					>
						@all
					</button>
					{mentionTargets.map((m) => (
						<button
							key={m.memberId}
							type="button"
							className={mentionBtnCls}
							title={`Insert @${m.memberName} mention`}
							onClick={() => insertMention(`@${m.memberName}`)}
						>
							<span className="truncate">@{m.memberName}</span>
						</button>
					))}
				</div>

				{replyTo && (
					<div className="flex items-center justify-between gap-2 min-w-0 px-2.5 py-1 rounded-[var(--ds-radius-md)] bg-[var(--ds-surface-2)] border border-[var(--ds-border)] text-[length:var(--ds-text-caption)] text-[var(--ds-text-2)]">
						<span className="min-w-0 [overflow-wrap:anywhere]">
							Replying to <strong>#{replyTo.seq}</strong> ({replyTo.fromName})
						</span>
						<button
							type="button"
							className="rooms-remove ds-btn-reset inline-flex flex-none items-center justify-center w-[22px] h-[22px] rounded-full text-[var(--ds-text-2)]"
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
					// Under 16px, iOS zooms the page when the field takes focus.
					className={`ds-focus-ring w-full min-h-[44px] max-h-[180px] [field-sizing:content] px-2.5 py-2 rounded-[var(--ds-radius-md)] border border-[var(--ds-control-border)] bg-[var(--ds-bg)] text-[var(--ds-text)] ${mobile ? "text-[length:max(16px,var(--ds-text-body))]" : "text-[length:var(--ds-text-body)]"} leading-[var(--ds-text-body-lh)] resize-y placeholder:truncate`}
					aria-label="Group message"
					placeholder={
						mobile ? "Message or @mention an agent…" : `Message ${room.title}…`
					}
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
					{!mobile && (
						<span className="ml-auto text-[length:var(--ds-text-caption)] text-[var(--ds-text-3)]">
							{keyCombo(["mod", "enter"])} to send
						</span>
					)}
					<button
						type="submit"
						className="ds-btn is-primary"
						title="Send the message to this group"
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
