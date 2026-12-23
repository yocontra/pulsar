import { Block, Button, List, ListItem } from "konsta/react";
import { CopyIcon, FileDiffIcon } from "lucide-react";
import type { FileContent } from "../../api/types.ts";
import { FilterSkeleton, useListFilter } from "../../components/ListFilter.tsx";
import { Skeleton, SkeletonText } from "../../components/ui/skeleton.tsx";
import { fileRoute } from "../../lib/file-links.ts";
import type { PageProps } from "../../lib/registry.tsx";
import { navigate } from "../../lib/router.ts";
import { PageShell } from "../../mobile/ui/PageShell.tsx";
import {
	Breadcrumb,
	copyPath,
	EntryIcon,
	FileBody,
	type FileWorkspace,
	FolderPlaceholder,
	fullPath,
	nameOf,
	SecretMark,
	useChangedFile,
	useTarget,
	useTree,
} from "./FilesPage.tsx";
import { moveFileFocus } from "./file-keys.ts";
import { truncatedNote } from "./folder-rows.ts";

function Actions({
	agentId,
	agent,
	path,
	content,
}: {
	agentId: string;
	agent: FileWorkspace | undefined;
	path: string;
	content: FileContent | undefined;
}) {
	const repoPath = useChangedFile(agentId, agent, content);
	return (
		<div className="flex items-center flex-wrap gap-1.5 min-w-0">
			{repoPath && (
				<Button
					tonal
					rounded
					inline
					className="p-tonal fv-kbtn"
					onClick={() =>
						navigate({
							view: "changes",
							id: agentId,
							file: repoPath,
							mode: "worktree",
						})
					}
				>
					<FileDiffIcon aria-hidden="true" />
					Open in Changes
				</Button>
			)}
			<Button
				tonal
				rounded
				inline
				className="p-tonal fv-kbtn"
				onClick={() => void copyPath(fullPath(agent, path))}
			>
				<CopyIcon aria-hidden="true" />
				Copy path
			</Button>
		</div>
	);
}

function FolderList({ agentId, path }: { agentId: string; path: string }) {
	const q = useTree(agentId, path);
	const t = q.data;
	const { field, matches } = useListFilter(
		t?.entries ?? [],
		"Filter this folder",
		(e) => e.name,
	);
	if (q.isPending)
		return (
			<>
				<FilterSkeleton />
				<List
					strong
					inset
					className="fv-klist ds-sk-group"
					role="status"
					aria-busy="true"
					aria-label="Loading folder"
				>
					{([4, 6, 3, 7, 5, 8] as const).map((w) => (
						<ListItem
							key={w}
							media={<Skeleton className="fv-icon" />}
							title={<SkeletonText w={w} />}
						/>
					))}
				</List>
			</>
		);
	const empty = FolderPlaceholder({
		isError: q.isError,
		error: q.error,
		onRetry: () => q.refetch(),
		tree: t,
	});
	if (empty) return empty;
	return (
		<>
			{field}
			{!matches.length && (
				<p className="ds-muted text-center">No matching files</p>
			)}
			<List
				strong
				inset
				className="fv-klist"
				role="group"
				aria-label="Files"
				onKeyDown={(e) => moveFileFocus(e, "button")}
			>
				{matches.map((e) => (
					<ListItem
						key={e.path}
						link
						linkComponent="button"
						linkProps={{ type: "button" }}
						media={<EntryIcon e={e} />}
						title={e.name}
						after={<SecretMark e={e} />}
						onClick={() => navigate(fileRoute(agentId, e.path))}
					/>
				))}
			</List>
			{t!.truncated && (
				<p className="fv-more m-0 p-4 text-[length:var(--ds-text-secondary)] text-[var(--ds-text-2)]">
					{truncatedNote(t!.entries.length)}
				</p>
			)}
		</>
	);
}

const SecretGate = (onReveal: () => void) => (
	<Block strong inset className="fv-secret" role="status">
		<p>
			<strong>This file may hold secrets</strong> such as keys, tokens or
			passwords that will appear on screen.
		</p>
		<Button tonal rounded inline className="p-tonal fv-kbtn" onClick={onReveal}>
			Show
		</Button>
	</Block>
);

/** The folder a path is in, for the bar's second line. */
const folderOf = (path: string) => {
	const i = path.lastIndexOf("/");
	return i < 0 ? undefined : path.slice(0, i);
};

export default function FilesPhone(props: PageProps) {
	const { agentId, path, line, agent, content, isDir, reveal } =
		useTarget(props);
	const title = path
		? nameOf(path)
		: (agent?.cwd?.split("/").filter(Boolean).pop() ?? "Files");
	return (
		<PageShell
			title={title}
			route={fileRoute(agentId, path)}
			subtitle={path ? folderOf(path) : undefined}
			large={false}
			className="p-kit"
			testId="files-page"
		>
			<div className="fv fv-phone flex flex-col min-h-0 text-[var(--ds-text)] font-sans [&_.ds-code-line]:scroll-my-24">
				<div className="fv-head flex items-center flex-wrap gap-x-3 gap-y-2 min-w-0 pt-2.5 pb-0 px-4">
					{path && (
						<Breadcrumb
							agentId={agentId}
							agent={agent}
							path={path}
							replace={false}
						/>
					)}
					<Actions
						agentId={agentId}
						agent={agent}
						path={path}
						content={isDir ? undefined : content.data}
					/>
				</div>
				{isDir ? (
					<FolderList key={path} agentId={agentId} path={path} />
				) : (
					<FileBody
						agentId={agentId}
						path={path}
						line={line}
						content={content.data}
						isError={content.isError}
						error={content.error}
						onRetry={() => content.refetch()}
						onReveal={reveal}
						secret={SecretGate}
					/>
				)}
			</div>
		</PageShell>
	);
}
