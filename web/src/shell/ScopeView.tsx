import {
	ArrowLeftIcon,
	ChevronRightIcon,
	FolderIcon,
	LaptopIcon,
	MegaphoneIcon,
	UsersIcon,
	XIcon,
} from "lucide-react";
import { useEffect, useState } from "react";
import { api, request } from "../api/client.ts";
import type {
	AgentRow,
	AgentsPage,
	ProjectOverlaps,
	TreeNode,
	Wake,
} from "../api/types.ts";
import { observer } from "../base/signals.ts";
import { Composer, type Target } from "../components/Composer.tsx";
import { useLive } from "../data/hooks.ts";
import { useAgents as useLiveAgents } from "../data/index.ts";
import {
	AgentAvatar,
	AgentStatus,
	EmptyState,
	ErrorState,
	SegmentedControl,
	Skeleton,
	WAKE_TAG,
	WAKE_WHY,
} from "../ds/index.ts";
import { Btn } from "../ds/ui/kit.tsx";
import { CloseX } from "../lib/CloseX.tsx";
import { copyText } from "../lib/clipboard.ts";
import { directDraftKey, moveDraft } from "../lib/composer-draft.ts";
import { num, plural, rollupOf, sentence } from "../lib/format.ts";
import { back, hrefFor, navigate } from "../lib/router.ts";
import { nodes, treeVersion } from "../lib/store.ts";
import { GroupSelection } from "./GroupSelection.tsx";

function wakeTotals(rows: { wake: Wake }[]): Record<Wake, number> {
	const t: Record<Wake, number> = {
		wakes: 0,
		"inbox-only": 0,
		held: 0,
		refuses: 0,
		queued: 0,
	};
	for (const r of rows) t[r.wake]++;
	return t;
}

const SCOPE_SEC =
	"scope bg-[var(--d-bg)] [&>:not(.pane-header)]:w-[calc(100%-64px)] [&>:not(.pane-header)]:max-w-[736px] [&>:not(.pane-header)]:mx-auto";
const PANE_HEAD =
	"pane-header !items-center !gap-3 h-16 !pl-6 !pr-5 !border-b !border-[var(--d-line)] flex-none [&_h1]:m-0 [&_h1]:truncate [&_.pane-title_p]:truncate [&_h1]:text-[15px] [&_h1]:leading-5 [&_h1]:font-[650] [&_.pane-title_p]:mt-0.5 [&_.pane-title_p]:mb-0 [&_.pane-title_p]:text-[var(--d-fg-2)] [&_.pane-title_p]:text-[12.5px] [&_.pane-title_p]:leading-[18px]";
const HEAD_ICO =
	"grid place-items-center size-8 rounded-[9px] bg-[var(--d-hover)] text-[var(--d-fg-2)] flex-none [&_svg]:size-[17px] [&_svg]:stroke-[1.75]";

export function useAgents(
	selectorOrIds: { selector?: string; ids?: string[] },
	limit = 12,
): AgentsPage | null {
	const ids = selectorOrIds.ids;
	const live = useLiveAgents({
		selector: selectorOrIds.selector ?? "",
		limit,
		enabled: !ids,
	});
	const [idsPage, setIdsPage] = useState<AgentsPage | null>(null);
	const key = ids?.join(",") ?? "";
	useEffect(() => {
		setIdsPage(null);
		if (!ids) return;
		let alive = true;
		Promise.all(
			ids.slice(0, limit).map((id) => api.agent(id).catch(() => null)),
		)
			.then((rows) => {
				if (!alive) return;
				const items = rows.filter((r): r is AgentRow => !!r);
				setIdsPage({
					items,
					total: ids.length,
					machines: new Set(items.map((i) => i.machineId)).size,
					totals: wakeTotals(items),
					nextCursor: null,
				});
			})
			.catch(() => {});
		return () => {
			alive = false;
		};
	}, [key]);
	if (ids) return idsPage;
	if (!live.data) return null;
	return {
		items: live.items.slice(0, limit),
		total: live.total,
		machines: live.machines,
		totals: live.totals ?? wakeTotals([]),
		nextCursor: null,
	};
}

// What happens to the message, in plain words, for the count line.
const WAKE_PLAIN: Record<keyof typeof WAKE_TAG, (n: number) => string> = {
	wakes: (n) => `${num(n)} ${n === 1 ? "gets" : "get"} it now`,
	"inbox-only": (n) =>
		`${num(n)} ${n === 1 ? "reads" : "read"} it at the next turn`,
	held: (n) => `${num(n)} ${n === 1 ? "holds" : "hold"} messages`,
	refuses: (n) => `${num(n)} ${n === 1 ? "refuses" : "refuse"} messages`,
	queued: (n) =>
		`${num(n)} ${n === 1 ? "gets" : "get"} it when the machine is back`,
};
const SHOW_ALL_MAX = 200;

function usualWake(
	page: AgentsPage,
): AgentsPage["items"][number]["wake"] | null {
	const counts = new Map<string, number>();
	if (page.totals)
		for (const [k, v] of Object.entries(page.totals)) counts.set(k, v ?? 0);
	else
		for (const a of page.items)
			counts.set(a.wake, (counts.get(a.wake) ?? 0) + 1);
	let best: string | null = null;
	for (const [k, v] of counts)
		if (v > 0 && (!best || v > counts.get(best)!)) best = k;
	return best as AgentsPage["items"][number]["wake"] | null;
}

function PreviewImpl({
	page,
	mobile,
	onShowAll,
	onRemove,
}: {
	page: AgentsPage | null;
	mobile: boolean;
	onShowAll?: () => void;
	onRemove?: (id: string) => void;
}) {
	const ulCls = mobile
		? "preview-list d-card"
		: "preview-list d-card !m-0 !p-1";
	const liCls = mobile
		? ""
		: "flex items-center gap-1 min-h-11 rounded-lg hover:bg-[var(--d-hover)] !border-t-0 min-w-0";
	if (!page)
		return (
			<div
				className={`preview loading${mobile ? "" : " mb-2"}`}
				aria-busy="true"
			>
				<ul className={ulCls}>
					{[0, 1, 2, 3].map((i) => (
						<li
							key={i}
							className={`gap-2.5 ${mobile ? "" : "px-2.5 "}${liCls}`}
						>
							<Skeleton
								data-shine=""
								className={
									mobile
										? "d-prev-skel-av size-[22px] rounded-md flex-none"
										: "size-[22px] rounded-md flex-none"
								}
							/>
							<Skeleton
								style={{ width: `${30 + ((i * 17) % 30)}%`, height: 10 }}
							/>
						</li>
					))}
				</ul>
			</div>
		);
	const more = page.total - page.items.length;
	const oneMachine = page.machines <= 1;
	const usual = usualWake(page);
	const open = (a: AgentRow) => navigate({ view: "agent", id: a.id });
	const facts = (a: AgentRow) => (
		<>
			{!oneMachine && (
				<span
					className={
						mobile
							? "muted d-prev-machine !text-[var(--d-fg-3)] text-[13px] whitespace-nowrap"
							: "min-w-0 truncate text-[var(--d-fg-3)] text-[13px]"
					}
				>
					{a.machine}
				</span>
			)}
			<AgentStatus
				state={a.state}
				since={a.stateSince}
				needsReason={a.needsYou?.reason}
				short
				lastSession={a.sessionFrom === "folder"}
				variant={a.state === "needs-you" ? "soft" : "plain"}
				className="ml-auto flex-none"
			/>
			{a.wake !== usual && (
				<span
					className={`wake w-${a.wake}${mobile ? "" : " !ml-0 flex-none text-right font-sans text-xs !text-[var(--d-fg-2)]"}`}
					title={sentence(`${WAKE_WHY[a.wake]}.`)}
				>
					{WAKE_TAG[a.wake]}
				</span>
			)}
		</>
	);
	return (
		<div className={`preview${mobile ? "" : " mb-2"}`}>
			<ul className={ulCls}>
				{page.items.map((a) =>
					mobile ? (
						<li key={a.id}>
							<button
								type="button"
								className="m-scope-row"
								onClick={() => open(a)}
							>
								<AgentAvatar harness={a.harness} size="sm" />
								<span className="name">{a.name}</span>
								{facts(a)}
								<ChevronRightIcon className="m-scope-go" aria-hidden="true" />
							</button>
						</li>
					) : (
						<li key={a.id} className={liCls}>
							<button
								type="button"
								className="flex flex-1 items-center gap-2.5 min-w-0 min-h-11 px-2.5 border-0 rounded-lg bg-transparent text-left text-inherit"
								onClick={() => open(a)}
							>
								<AgentAvatar harness={a.harness} size="sm" />
								<span className="min-w-0 truncate text-[var(--d-fg)] font-[550]">
									{a.name}
								</span>
								{facts(a)}
							</button>
							{onRemove && page.items.length > 1 && (
								<Btn
									cls="ds-btn is-ghost is-sm is-icon flex-none mr-1.5"
									aria-label={`Remove ${a.name} from this message`}
									title="Remove from this message"
									onClick={() => onRemove(a.id)}
								>
									<XIcon aria-hidden="true" />
								</Btn>
							)}
						</li>
					),
				)}
			</ul>
			{more > 0 &&
				(onShowAll && page.total <= SHOW_ALL_MAX ? (
					<Btn
						cls={mobile ? "m-text-btn" : "ds-btn is-sm mt-2"}
						onClick={onShowAll}
					>
						Show all {num(page.total)} agents
					</Btn>
				) : (
					<p className="muted mt-2 mx-1 mb-0 text-[var(--d-fg-3)] text-[13px]">
						And {plural(more, "more agent")}
					</p>
				))}
		</div>
	);
}

function nodeTitle(n: TreeNode, wide: boolean) {
	if (n.kind === "machine")
		return n.project
			? `Everyone in ${n.project} on ${n.label}`
			: `Everyone on ${n.label}`;
	if (n.machine && !wide) return `Everyone in ${n.label} on ${n.machine}`;
	return `Everyone in ${n.label}`;
}

function broadSelector(n: TreeNode) {
	return n.project === null ? n.selector : `project=${n.project}`;
}

function OverlappingEdits({
	project,
	machine,
}: {
	project: string;
	machine?: string;
}) {
	const [open, setOpen] = useState(false);
	const q = useLive(
		{
			queryKey: ["overlaps", project, machine ?? ""],
			poll: false,
			queryFn: () =>
				request<ProjectOverlaps>(
					`/project-overlaps?${new URLSearchParams({ project, ...(machine && { machine }) })}`,
				),
		},
		{ enabled: open },
	);
	return (
		<details
			className="d-overlaps"
			onToggle={(e) => setOpen(e.currentTarget.open)}
		>
			<summary>
				<ChevronRightIcon aria-hidden="true" />
				Overlapping edits
			</summary>
			{open && (
				<div className="d-overlaps-body">
					{q.isPending ? (
						<p>Checking recent edits…</p>
					) : q.isError ? (
						<ErrorState
							inline
							what="check for overlapping edits"
							error={q.error}
							onRetry={() => q.refetch()}
						/>
					) : (
						<>
							{!q.data?.items.length && !q.data?.counterparts?.length && (
								<p>No overlapping edits in the sessions checked.</p>
							)}
							{[
								...(q.data?.items ?? []).map((item) => ({
									...item,
									label: "Same file",
								})),
								...(q.data?.counterparts ?? []).map((item) => ({
									...item,
									label: "Separate worktrees",
								})),
							].map((item) => (
								<div
									className="d-overlaps-item"
									key={JSON.stringify([
										item.label,
										item.machine,
										item.path,
										item.agents.map((agent) => agent.id),
									])}
								>
									<small className="d-overlaps-label">
										{item.label} · {item.machine}
									</small>
									<p className="d-overlaps-path">{item.path}</p>
									<div className="d-overlaps-actions">
										{item.agents.map((a) => (
											<a
												className="ds-btn is-sm"
												key={a.id}
												href={hrefFor({
													view: a.id.includes("/sub:") ? "subagent" : "agent",
													id: a.id,
													event: a.event,
												})}
											>
												{a.name}
											</a>
										))}
										<Btn
											cls="ds-btn is-sm"
											onClick={() =>
												navigate({
													view: "ids",
													ids: item.agents.map((a) => a.id),
												})
											}
										>
											Message these agents
										</Btn>
									</div>
								</div>
							))}
							{!!q.data?.skipped && (
								<p>{plural(q.data.skipped, "session")} could not be checked.</p>
							)}
							{!!q.data?.linkedUnavailable?.length && (
								<p>
									Linked worktree checks are unavailable on{" "}
									{q.data.linkedUnavailable.join(", ")}.
								</p>
							)}
						</>
					)}
				</div>
			)}
		</details>
	);
}

function ScopeViewImpl({ id, mobile }: { id: string; mobile: boolean }) {
	const n = treeVersion.value >= 0 ? nodes.get(id) : undefined;
	const [wide, setWide] = useState(false);
	useEffect(() => setWide(false), [id]);
	const selector = n ? (wide ? broadSelector(n) : n.selector) : "";
	const [all, setAll] = useState(false);
	useEffect(() => setAll(false), [selector]);
	const page = useAgents({ selector }, all ? SHOW_ALL_MAX : mobile ? 6 : 12);
	if (!n) {
		return (
			<div className="scope p-8">
				<EmptyState
					text="This machine or project is not in the list."
					action={{
						label: "Back to Agents",
						onClick: () => navigate({ view: "home" }),
					}}
				/>
			</div>
		);
	}
	const machineName = n.kind === "project" ? n.machine : null;
	const title = nodeTitle(n, wide);
	const target: Target = {
		kind: "selector",
		selector,
		label: title.replace(/^Everyone/, "everyone"),
	};
	const wakeParts = Object.entries(page?.totals ?? {})
		.filter(([k, v]) => v && k in WAKE_PLAIN)
		.map(([k, v]) => WAKE_PLAIN[k as keyof typeof WAKE_TAG](v ?? 0));
	const filtersLabel = "Add filters";
	const oneMachine =
		n.kind === "machine"
			? n.project
				? n.label
				: null
			: wide
				? null
				: n.machine;
	const where =
		oneMachine ??
		(n.kind === "project" && page ? plural(page.machines, "machine") : null);
	const wakeLine = wakeParts.join(" · ");
	const overlaps = n.kind === "project" && n.project && (
		<OverlappingEdits
			key={selector}
			project={n.project}
			machine={wide ? undefined : (n.machineId ?? undefined)}
		/>
	);
	return (
		<section
			className={mobile ? "scope m-scope" : SCOPE_SEC}
			aria-label={title}
		>
			{mobile ? (
				<header className="m-sheet-head m-scope-head">
					<span className={`m-scope-ico is-${n.kind}`} aria-hidden="true">
						{n.kind === "machine" ? <LaptopIcon /> : <FolderIcon />}
					</span>
					<div className="m-scope-title">
						<h1>{n.kind === "machine" && n.project ? n.project : n.label}</h1>
						<p>
							{plural(page?.total ?? rollupOf(n).agents, "agent")}
							{where && ` on ${where}`}
						</p>
					</div>
					<CloseX onClick={back} />
				</header>
			) : (
				<header className={PANE_HEAD}>
					<span className={HEAD_ICO} aria-hidden="true">
						{n.kind === "machine" ? <LaptopIcon /> : <FolderIcon />}
					</span>
					<div className="pane-title">
						<h1>{title}</h1>
						<p>
							{page
								? `${plural(page.total, "agent")} on ${plural(page.machines, "machine")}`
								: `${plural(rollupOf(n).agents, "agent")}`}
							{n.reason && (
								<span>
									{" "}
									· {sentence(n.reason)}: messages wait until it's back
								</span>
							)}
						</p>
					</div>
					<Btn
						cls="ds-btn is-ghost is-sm flex-none"
						title="Copy the filter text of this list, for a script or another agent"
						onClick={() => void copyText(selector, "Copied the filter text")}
					>
						Copy filter
					</Btn>
					<Btn
						cls="ds-btn is-sm flex-none"
						onClick={() => navigate({ view: "broadcast", selector })}
						title="Choose who gets the message, and see who it reaches first"
					>
						<MegaphoneIcon aria-hidden="true" /> {filtersLabel}
					</Btn>
				</header>
			)}
			{mobile && n.reason && (
				<p className="m-scope-reason" role="note">
					{sentence(n.reason)}: messages wait until it's back
				</p>
			)}
			{machineName && (n.elsewhere ?? 0) > 0 && (
				<SegmentedControl
					label="Which machines"
					full={mobile}
					className={`scope-toggle${mobile ? "" : " mt-6 self-auto !w-max !max-w-[calc(100%-64px)] !ml-[max(32px,calc((100%-736px)/2))]"}`}
					value={wide ? "all" : "one"}
					options={[
						{ value: "one", label: `On ${machineName}` },
						{ value: "all", label: `On all ${n.elsewhere! + 1} machines` },
					]}
					onChange={(v) => setWide(v === "all")}
				/>
			)}
			{!mobile && wakeLine && (
				<p className="wake-summary mt-5 mb-3 text-[var(--d-fg-2)] text-[13px]">
					{wakeLine}
				</p>
			)}
			{mobile && (
				<div className="m-scope-body">
					<Preview
						page={page}
						mobile
						onShowAll={all ? undefined : () => setAll(true)}
					/>
					{overlaps}
				</div>
			)}
			{mobile && (
				<div className="m-scope-to">
					<p className="wake-summary">{wakeLine}</p>
					<Btn
						cls="m-text-btn"
						onClick={() => navigate({ view: "broadcast", selector })}
					>
						{filtersLabel}
					</Btn>
				</div>
			)}
			{!mobile && overlaps}
			{!mobile && (
				<Preview
					page={page}
					mobile={false}
					onShowAll={all ? undefined : () => setAll(true)}
				/>
			)}
			<Composer
				key={id}
				target={target}
				compact={mobile}
				inSheet={mobile}
				placeholder={
					mobile
						? "Message everyone here…"
						: `Message ${title.replace(/^Everyone/, "everyone")}…`
				}
				autofocus={!mobile}
			/>
		</section>
	);
}

function IdsViewImpl({ ids, mobile }: { ids: string[]; mobile: boolean }) {
	const page = useAgents({ ids }, 12);
	const label = `${plural(ids.length, "selected agent")}`;
	return (
		<section className={SCOPE_SEC} aria-label={label}>
			<header className={PANE_HEAD}>
				{mobile && (
					<Btn cls="icon-btn" onClick={back} aria-label="Back">
						<ArrowLeftIcon />
					</Btn>
				)}
				<span className={HEAD_ICO} aria-hidden="true">
					<UsersIcon />
				</span>
				<div className="pane-title">
					<h1>Message {label}</h1>
					<p>Each agent receives a separate message.</p>
				</div>
				<GroupSelection
					key={JSON.stringify(ids)}
					agents={page?.items}
					ids={ids}
					mobile={mobile}
				/>
			</header>
			<div className="h-4 flex-none" />
			<Preview
				page={page}
				mobile={mobile}
				onRemove={(gone) => {
					const left = ids.filter((x) => x !== gone);
					moveDraft(directDraftKey(ids), directDraftKey(left));
					navigate({ view: "ids", ids: left }, { replace: true });
				}}
			/>
			<Composer
				key={ids.join(",")}
				target={{ kind: "ids", ids, label }}
				compact={mobile}
				autofocus={!mobile}
			/>
		</section>
	);
}

const Preview = observer(PreviewImpl);
export const ScopeView = observer(ScopeViewImpl);
export const IdsView = observer(IdsViewImpl);
