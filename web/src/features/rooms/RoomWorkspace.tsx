import {
	ArrowUpRightIcon,
	ChevronDownIcon,
	ChevronRightIcon,
	FolderIcon,
	MessagesSquareIcon,
	PinIcon,
	PlusIcon,
	ReplyIcon,
	SendIcon,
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
import { showToast } from "../../lib/store.ts";
import { FILTER_TABS, KIND_LABEL, type KindFilter, ROLES } from "./useRooms.ts";

const MENTION_TOKEN_RE = /(@[a-zA-Z0-9._:@/-]{1,64})/g;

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
