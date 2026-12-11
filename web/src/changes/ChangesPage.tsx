/**
 * The phone's changes pages: the changed files (`#/changes/<id>`), and one
 * file's unified diff (`#/changes/<id>?f=<path>`), pushed on the agent's
 * page. Live like the desktop panel.
 */

import { useContext, useState } from "react";
import type { ChangedFile, ChangesMode } from "../api/types.ts";
import { useSubagent } from "../data/index.ts";
import { navigate } from "../lib/router.ts";
import { observer } from "../lib/signals.ts";
import { readStorage, writeStorage } from "../lib/storage.ts";
import { findAgent } from "../lib/store.ts";
import { AgentBar } from "../mobile/AgentBar.tsx";
import { IonContent } from "../mobile/ionic.ts";
import { PhoneSegmented } from "../mobile/ui/SegmentedControl.tsx";
import { ChangesCursor, useChanges } from "./data.ts";
import { FileDiff } from "./FileDiff.tsx";
import { Counts, Dir, FileList, StatusMark } from "./FileList.tsx";
import { HistoryNav } from "./HistoryNav.tsx";
import { MODE_LABEL, splitPath, unavailableText } from "./model.ts";
import { changesMode, setChangesMode } from "./panel-state.ts";
import "./changes.css";

/** A marker follows the same revision key that invalidates the cached diff. */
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
				{!id.includes("/sub:") && s?.repo && (
					<p className="cv-branch flex items-center gap-[5px] m-0 min-w-0 text-[12.5px] text-(--ds-text-2) [&_svg]:size-[13px] [&_svg]:flex-none">
						<span className="font-medium text-foreground">{s.repo}</span>
						<span aria-hidden="true">/</span>
						<span className="font-mono ds-ellipsis">
							{s.branch ??
								(s.head
									? `detached at ${s.head.slice(0, 7)}`
									: "no commits yet")}
						</span>
						{s.available && s.total > 0 && (
							<span className="cv-total inline-flex gap-1.5 text-[12.5px] font-medium text-(--ds-text-2) ds-num">
								<span className="add">+{s.added}</span>
								<span className="del">−{s.removed}</span>
							</span>
						)}
					</p>
				)}
			</div>
			{id.includes("/sub:") && (
				<HistoryNav id={id} next={s?.available ? s.nextCursor : undefined} />
			)}
			{!s && q.isError && (
				<p className="cv-empty" role="alert">
					{q.errorText}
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
					{id.includes("/sub:")
						? cursor || s.nextCursor
							? "No recorded edits in this part of the history."
							: "No recorded edits."
						: mode === "base" && s.base
							? `No changes on ${s.branch ?? "this branch"} since ${s.base.ref}`
							: `No changes in ${s.branch ?? "this worktree"}`}
				</p>
			)}
			{s?.available && s.files.length > 0 && (
				<>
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
					{s.truncated && (
						<p className="my-1 mx-3.5 text-[12px] text-[var(--ds-text-2)]">
							Showing {s.files.length} of {s.total} files.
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
		return (
			<p className="cv-empty" role="alert">
				{q.errorText}
			</p>
		);
	if (!s)
		return (
			<div className="cv-loading" aria-busy="true">
				<span className="ds-sr">Loading diff</span>
			</div>
		);
	if (!file)
		return (
			<p className="cv-empty" role="status">
				{cursor
					? "This file has no recorded edits in this part of the history."
					: "This file has no changes any more."}
			</p>
		);
	const others = s.files
		.slice(s.files.indexOf(file) + 1)
		.concat(s.files.slice(0, s.files.indexOf(file)));
	const next = others.find((f) => !review.reviewed(f));
	return (
		<div className="cv-phone cv-phone-file">
			<h2 className="cv-section-head">
				<StatusMark file={file} />
				<span className="cv-name">
					{file.oldPath ? (
						<span className="cv-dir">from {file.oldPath}</span>
					) : (
						<Dir dir={splitPath(path).dir} />
					)}
				</span>
				<Counts file={file} />
			</h2>
			<div className="flex flex-wrap gap-2 px-3 pb-2 [&_button]:border [&_button]:border-border [&_button]:rounded-lg [&_button]:px-3 [&_button]:py-1.5 [&_button]:bg-card [&_button]:text-foreground">
				<button
					type="button"
					aria-pressed={review.reviewed(file)}
					onClick={() => review.toggle(file)}
				>
					{review.reviewed(file) ? "Reviewed" : "Mark reviewed"}
				</button>
				{next && (
					<button
						type="button"
						onClick={() =>
							navigate({ view: "changes", id, file: next.path, mode, cursor })
						}
					>
						Next unreviewed file
					</button>
				)}
			</div>
			<FileDiff agentId={id} mode={mode} file={file} layout="unified" />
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
		<>
			<AgentBar
				route={route}
				name={
					file ? splitPath(file).name : isChild ? "Recorded edits" : "Changes"
				}
				sub={file && !isChild ? MODE_LABEL[mode] : a?.name}
				compactBack={false}
				className="p-sub-header p-changes-header"
			/>
			<IonContent className="p-plain">
				<ChangesCursor.Provider value={cursor}>
					{isChild && !child.data?.canReadChanges ? (
						child.isPending ? (
							<span className="cv-loading" aria-busy="true" />
						) : (
							<p className="cv-empty" role="status">
								Recorded edits are unavailable for this subagent.
							</p>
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
			</IonContent>
		</>
	);
}

export default observer(ChangesPageImpl);
