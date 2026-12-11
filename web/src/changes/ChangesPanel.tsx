/**
 * The desktop changes panel: what the agent's worktree has dirty (or what
 * its branch changed since the default branch), live. Files on top, the
 * selected file's diff below (side by side when the panel is wide), or every
 * file's diff with "Expand all" (each loads as it scrolls into view).
 */
import {
	ArrowUpRightIcon,
	BookmarkIcon,
	ChevronDownIcon,
	ChevronUpIcon,
	FoldVerticalIcon,
	GitBranchIcon,
	GitCommitHorizontalIcon,
	UnfoldVerticalIcon,
	XIcon,
} from "lucide-react";
import { useContext, useEffect, useMemo, useRef, useState } from "react";
import { request } from "../api/client.ts";
import type {
	ChangedFile,
	ChangesSummary,
	CommitAttribution,
	TurnCheckpoint,
} from "../api/types.ts";
import { ago, fullDate } from "../lib/format.ts";
import { navigate, route } from "../lib/router.ts";
import { observer } from "../lib/signals.ts";
import { ChangesCursor, useChanges } from "./data.ts";
import { FileDiff } from "./FileDiff.tsx";
import { Counts, Dir, FileList, StatusMark } from "./FileList.tsx";
import { HistoryNav } from "./HistoryNav.tsx";
import { MODE_LABEL, splitPath, unavailableText } from "./model.ts";
import { changesMode, SHORTCUT_LABEL, setChangesMode } from "./panel-state.ts";

/** Side by side from this panel width. */
const SPLIT_FROM = 860;

function useWidth(ref: React.RefObject<HTMLElement | null>): number {
	const [w, setW] = useState(0);
	useEffect(() => {
		const el = ref.current;
		if (!el || typeof ResizeObserver === "undefined") return;
		const ro = new ResizeObserver((entries) => {
			const e = entries[0];
			if (e) setW(e.contentRect.width);
		});
		ro.observe(el);
		return () => ro.disconnect();
	}, [ref]);
	return w;
}

function BranchLine({ s }: { s: ChangesSummary }) {
	return (
		<p className="cv-branch flex items-center gap-[5px] m-0 min-w-0 text-[12.5px] text-(--ds-text-2) [&_svg]:size-[13px] [&_svg]:flex-none">
			<GitBranchIcon aria-hidden="true" />
			<span className="font-medium text-[var(--ds-text)]">{s.repo}</span>
			<span aria-hidden="true">/</span>
			<span className="font-mono ds-ellipsis">
				{s.branch ??
					(s.head ? `detached at ${s.head.slice(0, 7)}` : "no commits yet")}
			</span>
			{s.upstream && (s.upstream.ahead > 0 || s.upstream.behind > 0) && (
				<span
					className="ds-num text-[var(--ds-text-2)]"
					title={`${s.upstream.ahead} ahead, ${s.upstream.behind} behind ${s.upstream.ref}`}
				>
					{s.upstream.ahead > 0 && `↑${s.upstream.ahead}`}
					{s.upstream.behind > 0 && ` ↓${s.upstream.behind}`}
				</span>
			)}
		</p>
	);
}

/** Expand all: one section per file; its diff loads once it nears the view. */
function ExpandedFile({
	agentId,
	mode,
	file,
	layout,
	root,
	current,
}: {
	agentId: string;
	mode: "worktree" | "base";
	file: ChangedFile;
	layout: "split" | "unified";
	root: React.RefObject<HTMLElement | null>;
	current: boolean;
}) {
	const ref = useRef<HTMLElement>(null);
	const [seen, setSeen] = useState(false);
	useEffect(() => {
		const el = ref.current;
		if (!el || seen) return;
		if (typeof IntersectionObserver === "undefined") {
			setSeen(true);
			return;
		}
		const io = new IntersectionObserver(
			(entries) => {
				if (entries.some((e) => e.isIntersecting)) setSeen(true);
			},
			{ root: root.current, rootMargin: "600px 0px" },
		);
		io.observe(el);
		return () => io.disconnect();
	}, [seen, root]);
	const { dir, name } = splitPath(file.path);
	return (
		<section
			ref={ref}
			className={`cv-section${current ? " current" : ""}`}
			data-path={file.path}
			aria-label={file.path}
		>
			<h3 className="cv-section-head">
				<StatusMark file={file} />
				<span className="cv-name">
					<span className="cv-base">{name}</span>
					<Dir dir={dir} />
				</span>
				<Counts file={file} />
			</h3>
			<FileDiff
				agentId={agentId}
				mode={mode}
				file={file}
				layout={layout}
				enabled={seen}
			/>
		</section>
	);
}

function ChangesPanelImpl({
	id,
	file: wanted,
	onClose,
}: {
	id: string;
	file: string | null;
	onClose: () => void;
}) {
	const cursor = useContext(ChangesCursor);
	const child = id.includes("/sub:");
	const currentRoute = route.value;
	const linked =
		currentRoute.view === "changes" && currentRoute.id === id
			? currentRoute
			: null;
	const mode = child ? "worktree" : (linked?.mode ?? changesMode.value);
	const q = useChanges(id, mode);
	const s = q.data?.agent === id && q.data.mode === mode ? q.data : undefined;
	const files = s?.files ?? [];
	const [selected, setSelected] = useState<string | null>(wanted);
	const [expandAll, setExpandAll] = useState(false);
	const [checkpoints, setCheckpoints] = useState<TurnCheckpoint[]>([]);
	const [commits, setCommits] = useState<CommitAttribution[]>([]);
	const panel = useRef<HTMLElement>(null);

	useEffect(() => {
		if (!id || child) {
			setCheckpoints([]);
			setCommits([]);
			return;
		}
		let ctrl: AbortController | null = null;
		const loadObs = () => {
			ctrl?.abort();
			ctrl = new AbortController();
			const { signal } = ctrl;
			const encId = encodeURIComponent(id);
			void Promise.allSettled([
				request<{ items: TurnCheckpoint[] }>(`/agents/${encId}/checkpoints`, {
					signal,
				}),
				request<{ items: CommitAttribution[] }>(`/agents/${encId}/commits`, {
					signal,
				}),
			]).then(([cpRes, cmRes]) => {
				if (signal.aborted) return;
				if (cpRes.status === "fulfilled") setCheckpoints(cpRes.value.items);
				if (cmRes.status === "fulfilled") setCommits(cmRes.value.items);
			});
		};
		loadObs();
		const onChanged = (e: Event) => {
			const detail = (e as CustomEvent<{ agentId?: string }>).detail;
			if (!detail?.agentId || detail.agentId === id) loadObs();
		};
		addEventListener("pulsar:checkpoints-changed", onChanged);
		return () => {
			ctrl?.abort();
			removeEventListener("pulsar:checkpoints-changed", onChanged);
		};
	}, [id, child]);
	const body = useRef<HTMLDivElement>(null);
	const width = useWidth(panel);
	const layout = width >= SPLIT_FROM ? "split" : "unified";

	useEffect(() => {
		if (wanted) setSelected(wanted);
	}, [wanted]);
	// Keep a selection: the first file, or the one after a file that went away.
	const index = files.findIndex((f) => f.path === selected);
	const missingRequested =
		child && !!wanted && selected === wanted && index < 0;
	const current: ChangedFile | null =
		index >= 0 ? files[index]! : missingRequested ? null : (files[0] ?? null);
	useEffect(() => {
		if (!files.length || index >= 0 || selected === null || missingRequested)
			return;
		// Files are sorted by path: the one after the file that went away.
		setSelected((files.find((f) => f.path > selected) ?? files.at(-1)!).path);
	}, [files, index, selected, missingRequested]);

	// Expand all starts at the selected file.
	useEffect(() => {
		if (!expandAll || !selected) return;
		body.current
			?.querySelector<HTMLElement>(`[data-path="${CSS.escape(selected)}"]`)
			?.scrollIntoView({ block: "start" });
	}, [expandAll]);

	const pick = (f: ChangedFile) => {
		if (cursor || linked)
			navigate(
				{
					view: "changes",
					id,
					file: f.path,
					cursor,
					...(child ? {} : { mode }),
				},
				{ replace: true },
			);
		setSelected(f.path);
		if (expandAll)
			body.current
				?.querySelector<HTMLElement>(`[data-path="${CSS.escape(f.path)}"]`)
				?.scrollIntoView({ block: "start" });
		else body.current?.scrollTo({ top: 0 });
	};
	const step = (d: 1 | -1) => {
		if (!files.length) return;
		const i = current ? files.indexOf(current) : -1;
		const f = files[Math.min(files.length - 1, Math.max(0, i + d))]!;
		pick(f);
		panel.current
			?.querySelector<HTMLElement>(
				`.cv-file[data-path="${CSS.escape(f.path)}"]`,
			)
			?.scrollIntoView({ block: "nearest" });
	};

	const title = useMemo(() => {
		if (!s?.available) return "";
		if (s.total === 0 && child)
			return cursor || s.nextCursor
				? "No recorded edits in this part of the history."
				: "No recorded edits.";
		if (s.total === 0)
			return mode === "base" && s.base
				? `No changes on ${s.branch ?? "this branch"} since ${s.base.ref}`
				: `No changes in ${s.branch ?? "this worktree"}`;
		return "";
	}, [s, mode, child, cursor]);

	return (
		<aside
			ref={panel}
			className="cv-panel flex-none w-[var(--cv-w,560px)] max-w-[60vw] min-w-0 flex flex-col min-h-0 border-l border-border bg-card text-foreground shadow-[-8px_0_24px_-16px_rgba(0,0,0,0.25)]"
			aria-label="Changes"
			onKeyDown={(e) => {
				const t = e.target as HTMLElement;
				if (t.tagName === "INPUT" || t.tagName === "TEXTAREA") return;
				if (e.key === "]") {
					e.preventDefault();
					step(1);
				} else if (e.key === "[") {
					e.preventDefault();
					step(-1);
				}
			}}
		>
			<header className="cv-head flex-none flex flex-col gap-1.5 py-2.5 pr-3 pl-4 border-b border-border">
				<div className="flex items-center gap-1.5 min-w-0">
					<h2 className="flex-1 flex items-baseline gap-2.5 m-0 text-[14px] font-semibold min-w-0">
						{child ? "Recorded edits" : "Changes"}
						{s?.available && s.total > 0 && (
							<span className="cv-total inline-flex gap-1.5 text-[12.5px] font-medium text-(--ds-text-2) ds-num">
								{s.total} {s.total === 1 ? "file" : "files"}
								<span className="add">+{s.added}</span>
								<span className="del">−{s.removed}</span>
							</span>
						)}
					</h2>
					<button
						type="button"
						className="d-btn sm icon"
						aria-label="Close changes"
						title={`Close (${SHORTCUT_LABEL})`}
						onClick={onClose}
					>
						<XIcon aria-hidden="true" />
					</button>
				</div>
				{!child && s?.repo && <BranchLine s={s} />}
				<div className="flex items-center gap-1.5 min-w-0 flex-wrap">
					{!child && (
						<div className="cv-modes" role="radiogroup" aria-label="Compare">
							{(["worktree", "base"] as const).map((m) => (
								<button
									key={m}
									type="button"
									role="radio"
									aria-checked={mode === m}
									className={`cv-mode${mode === m ? " on" : ""}`}
									title={
										m === "base"
											? `What the branch changed since ${s?.base?.ref ?? "the default branch"}, plus uncommitted work`
											: "Staged, unstaged and untracked changes since the last commit"
									}
									onClick={() => {
										setChangesMode(m);
										if (linked)
											navigate(
												{ view: "changes", id, mode: m },
												{ replace: true },
											);
									}}
								>
									{MODE_LABEL[m]}
									{m === "base" && s?.base && s.base.ahead > 0 && (
										<span className="text-[11px] text-[var(--ds-text-2)] ds-num">
											{s.base.ahead}
										</span>
									)}
								</button>
							))}
						</div>
					)}
					<span className="flex-1" />
					<button
						type="button"
						className="d-btn sm icon"
						aria-label="Previous file"
						title="Previous file ( [ )"
						disabled={!files.length}
						onClick={() => step(-1)}
					>
						<ChevronUpIcon aria-hidden="true" />
					</button>
					<button
						type="button"
						className="d-btn sm icon"
						aria-label="Next file"
						title="Next file ( ] )"
						disabled={!files.length}
						onClick={() => step(1)}
					>
						<ChevronDownIcon aria-hidden="true" />
					</button>
					<button
						type="button"
						className="d-btn sm"
						aria-pressed={expandAll}
						disabled={!files.length}
						onClick={() => setExpandAll((v) => !v)}
					>
						{expandAll ? (
							<FoldVerticalIcon aria-hidden="true" />
						) : (
							<UnfoldVerticalIcon aria-hidden="true" />
						)}
						{expandAll ? "Collapse" : "Expand all"}
					</button>
				</div>
			</header>
			{child && (
				<HistoryNav id={id} next={s?.available ? s.nextCursor : undefined} />
			)}
			{!child && (checkpoints.length > 0 || commits.length > 0) && (
				<details
					className="cv-obs flex-none border-b border-[var(--ds-border)] bg-[var(--ds-surface-2)]"
					open
				>
					<summary className="flex items-center gap-1.5 px-3.5 py-[7px] text-[12.5px] font-semibold text-foreground cursor-pointer select-none list-none [&::-webkit-details-marker]:hidden hover:bg-accent focus-visible:outline-2 focus-visible:outline-(--ds-focus) focus-visible:-outline-offset-2">
						<BookmarkIcon className="size-3.5" aria-hidden="true" />
						<span>Checkpoints &amp; commits</span>
						<span className="ml-auto text-[11.5px] font-medium text-[var(--ds-text-2)] ds-num">
							{checkpoints.length > 0 &&
								`${checkpoints.length} ${checkpoints.length === 1 ? "checkpoint" : "checkpoints"}`}
							{checkpoints.length > 0 && commits.length > 0 && " · "}
							{commits.length > 0 &&
								`${commits.length} ${commits.length === 1 ? "commit" : "commits"}`}
						</span>
					</summary>
					<div className="flex flex-col gap-1.5 max-h-[180px] overflow-y-auto px-3.5 pt-1 pb-2.5 border-t border-[var(--ds-hairline)] [&_code]:px-1.5 [&_code]:py-px [&_code]:rounded-sm [&_code]:bg-(--ds-control) [&_code]:border [&_code]:border-border [&_code]:text-foreground [&_code]:font-mono [&_code]:text-[11.5px]">
						{checkpoints[0] && (
							<div className="flex items-center flex-wrap gap-1.5 text-[12px] text-[var(--ds-text-2)]">
								<span className="font-medium text-[var(--ds-text)]">
									Latest checkpoint
								</span>
								<code>{checkpoints[0].id}</code>
								<code>{checkpoints[0].commitSha.slice(0, 7)}</code>
								<span className="ds-ellipsis text-[var(--ds-text-2)]">
									{checkpoints[0].filesChanged}{" "}
									{checkpoints[0].filesChanged === 1 ? "file" : "files"}
								</span>
								{checkpoints[0].label && (
									<span className="ds-ellipsis text-[var(--ds-text-2)]">
										{checkpoints[0].label}
									</span>
								)}
								<span
									className="ml-auto text-[11.5px] text-[var(--ds-text-3)] ds-num whitespace-nowrap"
									title={fullDate(checkpoints[0].createdAt)}
								>
									{ago(checkpoints[0].createdAt)}
								</span>
							</div>
						)}
						{commits.length > 0 && (
							<ul className="flex flex-col gap-1 m-0 p-0 list-none">
								{commits.map((c) => (
									<li
										key={c.sha}
										className="flex items-center gap-1.5 min-w-0 text-[12px] text-[var(--ds-text)]"
									>
										<GitCommitHorizontalIcon
											className="size-3.5 shrink-0"
											aria-hidden="true"
										/>
										<code className="cv-obs-code">
											{c.shortSha || c.sha.slice(0, 7)}
										</code>
										<span className="flex-1 ds-ellipsis">
											{c.summary ?? "Attributed commit"}
										</span>
										<span
											className="ml-auto text-[11.5px] text-[var(--ds-text-3)] ds-num whitespace-nowrap"
											title={fullDate(c.recordedAt)}
										>
											{ago(c.recordedAt)}
										</span>
										{c.eventId && (
											<a
												className="cv-obs-jump inline-flex items-center gap-0.5 px-1.5 py-0.5 rounded-sm border border-(--ds-control-border) bg-(--ds-control) text-primary text-[11.5px] font-medium no-underline whitespace-nowrap cursor-pointer hover:bg-(--ds-control-hover) focus-visible:outline-2 focus-visible:outline-(--ds-focus) focus-visible:outline-offset-1"
												href={`#/a/${encodeURIComponent(id)}?e=${encodeURIComponent(c.eventId)}`}
												title="Jump to originating turn"
											>
												Turn
												<ArrowUpRightIcon
													className="size-3"
													aria-hidden="true"
												/>
											</a>
										)}
									</li>
								))}
							</ul>
						)}
					</div>
				</details>
			)}
			{!s && q.isError && (
				<p className="cv-empty" role="alert">
					{q.errorText}{" "}
					<button type="button" className="link" onClick={() => q.refetch()}>
						Retry
					</button>
				</p>
			)}
			{!s && !q.isError && (
				<div className="cv-loading" aria-busy="true">
					<span className="ds-sr">Loading changes</span>
				</div>
			)}
			{s && !s.available && (
				<p className="cv-empty" role="status">
					{unavailableText(s)}
				</p>
			)}
			{s?.available && s.total === 0 && (
				<p className="cv-empty" role="status">
					{title}
				</p>
			)}
			{s?.available && files.length > 0 && (
				<>
					<div className="flex-none max-h-[34%] overflow-y-auto border-b border-[var(--ds-border)] py-1">
						<FileList
							files={files}
							selected={current?.path ?? null}
							onSelect={pick}
							label="Changed files"
						/>
						{s.truncated && (
							<p className="my-1 mx-3.5 text-[12px] text-[var(--ds-text-2)]">
								Showing {files.length} of {s.total} files.
							</p>
						)}
					</div>
					<div
						ref={body}
						role="region"
						className="cv-body flex-1 min-h-0 overflow-auto overscroll-contain focus-visible:outline-none focus-visible:shadow-[inset_0_0_0_2px_var(--ds-focus)]"
						// biome-ignore lint/a11y/noNoninteractiveTabindex: a scrollable region must be keyboard-reachable
						tabIndex={0}
						aria-label={
							expandAll ? "Every file's diff" : `Diff of ${current?.path ?? ""}`
						}
					>
						{missingRequested && !expandAll && (
							<p className="cv-empty" role="status">
								This file has no recorded edits in this part of the history.
							</p>
						)}
						{expandAll
							? files.map((f) => (
									<ExpandedFile
										key={f.path}
										agentId={id}
										mode={mode}
										file={f}
										layout={layout}
										root={body}
										current={f.path === current?.path}
									/>
								))
							: current && (
									<>
										<h3 className="cv-section-head sticky">
											<StatusMark file={current} />
											<span className="cv-name">
												<span className="cv-base">{current.path}</span>
												{current.oldPath && (
													<span className="cv-dir">from {current.oldPath}</span>
												)}
											</span>
											<Counts file={current} />
										</h3>
										<FileDiff
											key={current.path}
											agentId={id}
											mode={mode}
											file={current}
											layout={layout}
										/>
									</>
								)}
					</div>
				</>
			)}
		</aside>
	);
}

export default observer(ChangesPanelImpl);
