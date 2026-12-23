import { useContext, useState } from "react";
import type { ChangedFile, ChangesMode } from "../api/types.ts";
import { ContentSkeleton } from "../components/ui/ContentSkeleton.tsx";
import { Btn } from "../components/ui/kit.tsx";
import { SkeletonText } from "../components/ui/skeleton.tsx";
import { useSubagent } from "../data/index.ts";
import { EmptyState, ErrorState, num, plural } from "../ds/index.ts";
import { navigate } from "../lib/router.ts";
import { observer } from "../lib/signals.ts";
import { readStorage, writeStorage } from "../lib/storage.ts";
import { findAgent } from "../lib/store.ts";
import { PageShell } from "../mobile/ui/PageShell.tsx";
import { PhoneSegmented } from "../mobile/ui/SegmentedControl.tsx";
import { ChangesCursor, useChanges } from "./data.ts";

type ChangesQuery = ReturnType<typeof useChanges>;

/** A failed load: an expired history link cannot be retried. */
function LoadFailed({
	id,
	q,
	what,
}: {
	id: string;
	q: ChangesQuery;
	what: string;
}) {
	return q.expired ? (
		<EmptyState
			text="This edit history link has expired."
			action={{
				label: "Show the latest edits",
				onClick: () => navigate({ view: "changes", id }, { replace: true }),
			}}
		/>
	) : (
		<ErrorState what={what} error={q.error} onRetry={() => q.refetch()} />
	);
}

import { FileDiff } from "./FileDiff.tsx";
import { Counts, Dir, FileList, StatusMark } from "./FileList.tsx";
import { HistoryNav } from "./HistoryNav.tsx";
import { MODE_LABEL, splitPath, unavailableText } from "./model.ts";
import { changesMode, setChangesMode } from "./panel-state.ts";
import "./changes.css";

function useFileReview(id: string, mode: ChangesMode, cursor?: string) {
	const prefix = JSON.stringify([id, mode, cursor ?? ""]);
	const [, refresh] = useState(0);
	const key = (f: ChangedFile) => `pulsar.review.${prefix}:${f.path}`;
	const reviewed = (f: ChangedFile) => readStorage(key(f)) === f.key;
	function toggle(f: ChangedFile) {
		writeStorage(key(f), reviewed(f) ? null : f.key);
		refresh((n) => n + 1);
	}
	return { reviewed, toggle };
}

function ListPage({ id, mode }: { id: string; mode: ChangesMode }) {
	const cursor = useContext(ChangesCursor);
	const review = useFileReview(id, mode, cursor);
	const q = useChanges(id, mode);
	const s = q.data?.agent === id && q.data.mode === mode ? q.data : undefined;
	return (
		<div className="cv-phone">
			<div className="cv-head flex-none flex flex-col gap-1.5">
				{!id.includes("/sub:") && (
					<PhoneSegmented
						label="Compare"
						className="w-full"
						value={mode}
						options={(["worktree", "base"] as const).map((m) => ({
							value: m,
							label: MODE_LABEL[m],
						}))}
						onChange={(m) => {
							setChangesMode(m);
							navigate(
								{ view: "changes", id, mode: m, cursor },
								{ replace: true },
							);
						}}
					/>
				)}
				{!id.includes("/sub:") && !s && !q.isError && (
					<div
						className="text-[length:var(--ds-text-footnote)]"
						aria-hidden="true"
					>
						<SkeletonText w={6} />
					</div>
				)}
				{!id.includes("/sub:") && s?.repo && (
					<p className="cv-branch flex items-center gap-[5px] m-0 min-w-0 text-[length:var(--ds-text-footnote)] text-(--ds-text-2)">
						<span className="font-medium text-foreground ds-ellipsis min-w-0 max-w-[45%]">
							{s.repo}
						</span>
						<span aria-hidden="true">/</span>
						<span className="font-mono ds-ellipsis min-w-0 flex-[0_1_auto]">
							{s.branch ??
								(s.head
									? `Detached at ${s.head.slice(0, 7)}`
									: "No commits yet")}
						</span>
						{s.available && s.total > 0 && (
							<span className="cv-total flex-none inline-flex gap-1.5 font-medium text-(--ds-text-2) ds-num">
								<span className="add">+{num(s.added)}</span>
								<span className="del">−{num(s.removed)}</span>
							</span>
						)}
					</p>
				)}
			</div>
			{id.includes("/sub:") && (
				<HistoryNav id={id} next={s?.available ? s.nextCursor : undefined} />
			)}
			{!s && q.isError && (
				<LoadFailed
					id={id}
					q={q}
					what={
						id.includes("/sub:")
							? "load the recorded edits"
							: "load the changes"
					}
				/>
			)}
			{!s && !q.isError && (
				<div className="cv-card">
					<ContentSkeleton
						layout="rows"
						rowClass="cv-file"
						label="Loading changes"
					/>
				</div>
			)}
			{s && !s.available && <EmptyState text={unavailableText(s)} />}
			{s?.available && s.total === 0 && (
				<EmptyState
					text={
						id.includes("/sub:")
							? cursor || s.nextCursor
								? "No recorded edits in this part of the history."
								: "No recorded edits."
							: mode === "base" && s.base
								? `No changes on ${s.branch ?? "this branch"} since ${s.base.ref}`
								: `No changes in ${s.branch ?? "this worktree"}`
					}
				/>
			)}
			{s?.available && s.files.length > 0 && (
				<>
					<div className="cv-card">
						<FileList
							files={s.files}
							label="Changed files"
							reviewed={review.reviewed}
							onSelect={(f) =>
								navigate({
									view: "changes",
									id,
									file: f.path,
									...(id.includes("/sub:") ? {} : { mode }),
									cursor,
								})
							}
						/>
					</div>
					{s.truncated && (
						<p className="my-2 mx-4 text-[length:var(--ds-text-footnote)] text-[var(--ds-text-2)]">
							Showing {num(s.files.length)} of {plural(s.total, "file")}.
						</p>
					)}
				</>
			)}
		</div>
	);
}

function FilePage({
	id,
	mode,
	path,
}: {
	id: string;
	mode: ChangesMode;
	path: string;
}) {
	const q = useChanges(id, mode);
	const s = q.data?.agent === id && q.data.mode === mode ? q.data : undefined;
	const file = s?.files.find((f) => f.path === path);
	const cursor = useContext(ChangesCursor);
	const review = useFileReview(id, mode, cursor);
	if (!s && q.isError)
		return <LoadFailed id={id} q={q} what="load this diff" />;
	if (!s) return <ContentSkeleton layout="code" label="Loading diff" />;
	if (!file)
		return (
			<EmptyState
				text={
					cursor
						? "This file has no recorded edits in this part of the history."
						: "This file has no changes any more."
				}
			/>
		);
	const idx = s.files.indexOf(file);
	const next = [...s.files.slice(idx + 1), ...s.files.slice(0, idx)].find(
		(f) => !review.reviewed(f),
	);
	return (
		<div className="cv-phone cv-phone-file">
			<h2 className="cv-section-head">
				<StatusMark file={file} word />
				<span className="cv-name">
					{file.oldPath ? (
						<span className="cv-dir">from {file.oldPath}</span>
					) : (
						<Dir dir={splitPath(path).dir} />
					)}
				</span>
				<Counts file={file} />
			</h2>
			<FileDiff agentId={id} mode={mode} file={file} layout="unified" />
			<div className="cv-review-bar">
				<Btn
					cls={review.reviewed(file) ? "m-btn gray" : "m-btn"}
					aria-pressed={review.reviewed(file)}
					onClick={() => review.toggle(file)}
				>
					{review.reviewed(file) ? "Reviewed" : "Mark reviewed"}
				</Btn>
				{next && (
					<Btn
						cls="m-btn gray"
						onClick={() =>
							navigate({ view: "changes", id, file: next.path, mode, cursor })
						}
					>
						Next unreviewed file
					</Btn>
				)}
			</div>
		</div>
	);
}

function ChangesPageImpl({
	id,
	file,
	mode: requestedMode,
	cursor,
}: {
	id: string;
	file?: string;
	mode?: ChangesMode;
	cursor?: string;
}) {
	const isChild = id.includes("/sub:");
	const child = useSubagent(isChild ? id : null);
	const mode = isChild ? "worktree" : (requestedMode ?? changesMode.value);
	const a = isChild ? child.data : findAgent(id);
	const route = {
		view: "changes" as const,
		id,
		...(file ? { file } : {}),
		...(cursor ? { cursor } : {}),
	};
	return (
		<PageShell
			title={
				file ? splitPath(file).name : isChild ? "Recorded edits" : "Changes"
			}
			subtitle={file && !isChild ? MODE_LABEL[mode] : a?.name}
			route={route}
			large={false}
			className="p-kit"
			testId="changes-page"
		>
			<ChangesCursor.Provider value={cursor}>
				{isChild && !child.data?.canReadChanges ? (
					child.isPending ? (
						<ContentSkeleton layout="code" label="Loading changes" />
					) : (
						<EmptyState text="Recorded edits are unavailable for this subagent." />
					)
				) : file ? (
					<>
						{cursor && <HistoryNav id={id} />}
						<FilePage id={id} mode={mode} path={file} />
					</>
				) : (
					<ListPage id={id} mode={mode} />
				)}
			</ChangesCursor.Provider>
		</PageShell>
	);
}

export default observer(ChangesPageImpl);
