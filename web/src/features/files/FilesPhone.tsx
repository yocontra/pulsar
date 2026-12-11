/**
 * The phone's file viewer: one pushed page per folder or file
 * (`#/file/<agent>?path=<path>`), on the phone's PageShell. A folder is a
 * Konsta inset list; a file shows under Copy path / Open in Changes; a
 * secret-looking file waits behind Show. The pieces it shares with the
 * desktop live in FilesPage.tsx.
 */

import { Block, Button, List, ListItem } from "konsta/react";
import { CopyIcon, FileDiffIcon } from "lucide-react";
import type { FileContent } from "../../api/types.ts";
import { fileRoute } from "../../lib/file-links.ts";
import type { PageProps } from "../../lib/registry.tsx";
import { navigate } from "../../lib/router.ts";
import { PageShell } from "../../mobile/ui/PageShell.tsx";
import {
	Breadcrumb,
	CloseFileViewer,
	copyPath,
	EntryIcon,
	FileBody,
	type FileWorkspace,
	FolderPlaceholder,
	fullPath,
	nameOf,
	useChangedFile,
	useTarget,
	useTree,
} from "./FilesPage.tsx";
import { moveFileFocus } from "./file-keys.ts";

/** Copy path, and Open in Changes when the file has uncommitted changes. */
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
		<div className="flex items-center gap-1.5 flex-none">
			{repoPath && (
				<Button
					tonal
					rounded
					small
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
				small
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

/** One folder's entries as an inset list; a row opens a folder or file. */
function FolderList({ agentId, path }: { agentId: string; path: string }) {
	const q = useTree(agentId, path);
	const t = q.data;
	const empty = FolderPlaceholder({ isError: q.isError, tree: t });
	if (empty) return empty;
	return (
		<>
			<List
				strong
				inset
				className="fv-klist"
				role="group"
				aria-label="Files"
				onKeyDown={(e) => moveFileFocus(e, "button")}
			>
				{t!.entries.map((e) => (
					<ListItem
						key={e.path}
						link
						linkComponent="button"
						linkProps={{ type: "button" }}
						media={<EntryIcon e={e} />}
						title={e.name}
						onClick={() => navigate(fileRoute(agentId, e.path))}
					/>
				))}
			</List>
			{t!.truncated && (
				<p className="fv-more">
					Showing the first {t!.entries.length} entries.
				</p>
			)}
		</>
	);
}

/** Show for a file that may hold secrets: read only on this tap. */
const SecretGate = (onReveal: () => void) => (
	<Block strong inset className="fv-secret" role="status">
		<p>
			<strong>This file may hold secrets</strong> (keys, tokens or passwords).
			Showing it puts them on this screen.
		</p>
		<Button tonal rounded inline className="p-tonal fv-kbtn" onClick={onReveal}>
			Show
		</Button>
	</Block>
);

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
			large={false}
			end={<CloseFileViewer agentId={agentId} />}
			className="p-kit"
			testId="files-page"
		>
			<div className="fv fv-phone flex flex-col min-h-0 text-[var(--ds-text)] font-sans [&_.ds-code-line]:scroll-my-24">
				<div className="fv-head flex items-center flex-wrap gap-x-3 gap-y-2 pt-2.5 pb-0 px-4">
					<Breadcrumb
						agentId={agentId}
						agent={agent}
						path={path}
						replace={false}
					/>
					<Actions
						agentId={agentId}
						agent={agent}
						path={path}
						content={isDir ? undefined : content.data}
					/>
				</div>
				{isDir ? (
					<FolderList agentId={agentId} path={path} />
				) : (
					<FileBody
						agentId={agentId}
						path={path}
						line={line}
						content={content.data}
						isError={content.isError}
						onReveal={reveal}
						secret={SecretGate}
					/>
				)}
			</div>
		</PageShell>
	);
}
