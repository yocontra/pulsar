import { useQuery } from "@tanstack/react-query";
import {
	ChevronRightIcon,
	CopyIcon,
	FileDiffIcon,
	FileIcon,
	FolderIcon,
	LockIcon,
} from "lucide-react";
import { type ReactNode, useEffect, useState } from "react";
import { api } from "../../api/client.ts";
import type { FileContent, FileEntry, FileTree } from "../../api/types.ts";
import { useChangesPeek } from "../../changes/data.ts";
import { STATUS_LABEL } from "../../changes/model.ts";
import { FilterSkeleton, useListFilter } from "../../components/ListFilter.tsx";
import { ContentSkeleton } from "../../components/ui/ContentSkeleton.tsx";
import { Btn } from "../../components/ui/kit.tsx";
import {
	Skeleton,
	SkeletonGroup,
	SkeletonText,
} from "../../components/ui/skeleton.tsx";
import { queryClient, useLiveEvent } from "../../data/hooks.ts";
import { useAgent, useSubagent } from "../../data/index.ts";
import { EmptyState, ErrorState, PageHeader } from "../../ds/index.ts";
import { humanSize as formatBytes } from "../../lib/attachments.ts";
import { fileRoute } from "../../lib/file-links.ts";
import { plural } from "../../lib/format.ts";
import type { PageProps } from "../../lib/registry.tsx";
import { backBy, navigate, stack } from "../../lib/router.ts";
import { findAgent } from "../../lib/store.ts";
import { toast } from "../../lib/toast.ts";
import { DocumentCard } from "../../session/media.tsx";
import { useGitStatus } from "../git/run.ts";
import { FileReader } from "./FileReader.tsx";
import { moveFileFocus } from "./file-keys.ts";
import {
	type ChangeMark,
	changeMarks,
	repoLead,
	truncatedNote,
	typeLabel,
} from "./folder-rows.ts";
import "./files.css";

const POLL_MS = 30_000;

function useLiveFiles(agentId: string) {
	useGitStatus(agentId);
	useLiveEvent("git", (e) => {
		if (e.agentId !== agentId) return;
		void queryClient.invalidateQueries({
			predicate: (q) => q.queryKey[0] === "files" && q.queryKey[2] === agentId,
		});
	});
}

export const useTree = (agentId: string, path: string, enabled = true) =>
	useQuery(
		{
			queryKey: ["files", "tree", agentId, path],
			queryFn: ({ signal }) => api.fileTree(agentId, path, signal),
			enabled,
			staleTime: 5_000,
			refetchInterval: POLL_MS,
			retry: false,
		},
		queryClient,
	);

const useContent = (agentId: string, path: string, reveal: boolean) =>
	useQuery(
		{
			queryKey: ["files", "content", agentId, path, reveal],
			queryFn: ({ signal }) => api.fileContent(agentId, path, signal, reveal),
			enabled: !!path,
			staleTime: 5_000,
			refetchInterval: POLL_MS,
			...(reveal ? { gcTime: 0 } : {}),
			retry: false,
		},
		queryClient,
	);

export function useTarget({ arg, params }: PageProps) {
	const agentId = arg;
	const path = (params.path ?? "").replace(/^\/+|\/+$/g, "");
	const n = Number(params.line);
	const line = Number.isSafeInteger(n) && n > 0 ? n : undefined;
	const childId = agentId.includes("/sub:") ? agentId : null;
	const parent = useAgent(childId ? null : agentId || null).data;
	const child = useSubagent(childId).data;
	const agent = childId ? child : parent;
	useLiveFiles(!childId && parent && !parent.archived ? agentId : "");
	const [shown, setShown] = useState<string | null>(null);
	const key = `${agentId}\u0000${path}`;
	const content = useContent(agentId, path, shown === key);
	const reveal = () => setShown(key);
	useEffect(() => () => setShown(null), [key]);
	const isDir =
		!path ||
		(content.data?.available === false && content.data.reason === "not_file");
	return { agentId, path, line, agent, content, isDir, reveal };
}

export type FileWorkspace = {
	archived?: boolean;
	cwd?: string | null;
	canReadChanges?: boolean;
};

const canReadChanges = (agentId: string, agent: FileWorkspace | undefined) =>
	!!agent &&
	!agent.archived &&
	(!agentId.includes("/sub:") || !!agent.canReadChanges);

export function useChangedFile(
	agentId: string,
	agent: FileWorkspace | undefined,
	content: FileContent | undefined,
) {
	const repoPath = content?.available ? content.repoPath : null;
	const canRead = canReadChanges(agentId, agent);
	const changes = useChangesPeek(repoPath && canRead ? agentId : "").data;
	return repoPath &&
		changes?.available &&
		changes.files.some((f) => f.path === repoPath)
		? repoPath
		: null;
}

export const nameOf = (p: string) => p.split("/").pop() ?? p;

/** Names that often hold keys or passwords: the list marks them with a lock. */
export const maySecret = (name: string) =>
	/^\.env(\.|$)|\.(pem|key|p12|pfx|keystore)$|^id_(rsa|ed25519|ecdsa)$|^\.npmrc$|^\.netrc$|credentials/i.test(
		name,
	);

export function fullPath(
	agent: FileWorkspace | undefined,
	path: string,
): string {
	const cwd = agent?.cwd;
	if (!cwd || !path) return cwd || path;
	return `${cwd.replace(/\/+$/, "")}/${path}`;
}

export async function copyPath(path: string): Promise<void> {
	try {
		await navigator.clipboard.writeText(path);
		toast("Path copied", { tone: "success", description: path });
	} catch {
		toast("Couldn't copy the path", { tone: "error" });
	}
}

const UNAVAILABLE: Record<string, string> = {
	workspace_missing: "The workspace folder is no longer on this machine.",
	no_cwd: "This agent has no folder.",
	refused: "Files in .git aren't shown.",
	unsupported: "Update Pulsar on that machine to browse files.",
	unavailable: "Try opening this folder again.",
};

export const unavailableText = (reason: string | undefined) =>
	(reason && UNAVAILABLE[reason]) || "This file isn't in the agent's folder.";

type NavP = { agentId: string; path: string; replace: boolean };
type TreeP = {
	agentId: string;
	e: FileEntry;
	current: string;
	currentIsDir: boolean;
	depth: number;
};

export function Breadcrumb({
	agentId,
	agent,
	path,
	replace,
}: NavP & { agent: FileWorkspace | undefined }) {
	const segs = path ? path.split("/") : [];
	const top =
		agent?.cwd?.split("/").filter(Boolean).pop() ??
		findAgent(agentId)?.name ??
		"Folder";
	const go = (to: string) => navigate(fileRoute(agentId, to), { replace });
	return (
		<nav
			className="fv-crumbs flex items-center flex-wrap gap-0.5 min-w-0 flex-1 text-[length:var(--ds-text-secondary)]"
			aria-label="Path"
		>
			<Btn cls="fv-crumb" onClick={() => go("")}>
				{top}
			</Btn>
			{segs.map((s, i) => {
				const to = segs.slice(0, i + 1).join("/");
				return (
					<span
						key={to}
						className="inline-flex items-center gap-0.5 min-w-0 max-w-full"
					>
						<ChevronRightIcon
							className="size-3.5 text-[var(--ds-text-2)] flex-none"
							aria-hidden="true"
						/>
						{i === segs.length - 1 ? (
							<span className="fv-crumb is-current" aria-current="page">
								{s}
							</span>
						) : (
							<Btn cls="fv-crumb" onClick={() => go(to)}>
								{s}
							</Btn>
						)}
					</span>
				);
			})}
		</nav>
	);
}

export function closeFileViewer(agentId: string) {
	const pages = stack.peek();
	const origin = pages.findLastIndex(
		(r) => r.view !== "page" || r.name !== "file" || r.arg !== agentId,
	);
	if (origin > 0) backBy(pages.length - 1 - origin);
	else
		navigate(
			{ view: agentId.includes("/sub:") ? "subagent" : "agent", id: agentId },
			{ replace: true },
		);
}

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
	const goChanges = () =>
		repoPath &&
		navigate({
			view: "changes",
			id: agentId,
			file: repoPath,
			mode: "worktree",
		});
	return (
		<div className="flex items-center flex-wrap gap-1.5 min-w-0">
			{repoPath && (
				<Btn cls="ds-btn ds-focus-ring" onClick={goChanges}>
					<FileDiffIcon aria-hidden="true" />
					Open in Changes
				</Btn>
			)}
			<Btn
				cls="ds-btn ds-focus-ring"
				onClick={() => void copyPath(fullPath(agent, path))}
			>
				<CopyIcon aria-hidden="true" />
				Copy path
			</Btn>
		</div>
	);
}

export function FolderPlaceholder({
	isError,
	error,
	onRetry,
	tree,
	changesCol,
}: {
	isError: boolean;
	error?: unknown;
	onRetry?: () => unknown;
	tree: FileTree | undefined;
	/** The Changes column is likely: the placeholder table shows it too. */
	changesCol?: boolean;
}) {
	if (isError && !tree)
		return (
			<ErrorState what="read this folder" error={error} onRetry={onRetry} />
		);
	if (!tree)
		return (
			<>
				<FilterSkeleton />
				<SkeletonGroup
					label="Loading folder"
					className="pointer-events-none overflow-hidden"
				>
					{/* The table of FolderList, so the rows do not move on load. */}
					<table className="fv-table" aria-hidden="true">
						<colgroup>
							<col />
							<col className="fv-col-type" />
							{changesCol && <col className="fv-col-changes" />}
						</colgroup>
						<thead>
							<tr>
								<th>Name</th>
								<th>Type</th>
								{changesCol && <th>Changes</th>}
							</tr>
						</thead>
						<tbody>
							{([6, 4, 7, 5, 3, 8] as const).map((w) => (
								<tr key={w}>
									<td>
										<div className="fv-row">
											<Skeleton className="size-[15px] shrink-0" />
											<span className="min-w-0 flex-1">
												<SkeletonText w={w} />
											</span>
										</div>
									</td>
									<td />
									{changesCol && <td />}
								</tr>
							))}
						</tbody>
					</table>
				</SkeletonGroup>
			</>
		);
	if (!tree.available)
		return (
			<EmptyState
				text={
					tree.reason === "not_found"
						? "This folder isn't in the agent's folder."
						: unavailableText(tree.reason)
				}
			/>
		);
	if (!tree.entries.length)
		return <EmptyState icon={<FolderIcon />} text="This folder is empty." />;
	return null;
}

function ChangeCell({
	mark,
	exact,
}: {
	mark: ChangeMark | undefined;
	exact: boolean;
}) {
	if (!mark) return null;
	// A long change list is cut short, so a folder's count could be too low.
	if (mark.kind === "dir")
		return <>{exact ? plural(mark.count, "changed file") : "Has changes"}</>;
	return (
		<span
			className={
				mark.status === "conflicted" ? "text-[var(--ds-danger-text)]" : ""
			}
		>
			{STATUS_LABEL[mark.status]}
		</span>
	);
}

function FolderList({
	agentId,
	agent,
	path,
	replace,
}: NavP & { agent: FileWorkspace | undefined }) {
	const q = useTree(agentId, path);
	const t = q.data;
	const readsChanges = canReadChanges(agentId, agent);
	const changes = useChangesPeek(readsChanges ? agentId : "").data;
	// Null: no repository, or the agent's folder is outside it. No column then.
	const lead = changes?.available ? repoLead(changes.root, agent?.cwd) : null;
	const marks =
		lead === null || !t || !changes
			? null
			: changeMarks(t.entries, changes.files, lead);
	const { field, matches } = useListFilter(
		t?.entries ?? [],
		"Filter this folder",
		(e) => e.name,
	);
	const empty = FolderPlaceholder({
		isError: q.isError,
		error: q.error,
		onRetry: () => q.refetch(),
		tree: t,
		changesCol: readsChanges && changes?.available !== false,
	});
	if (empty || !t) return empty;
	return (
		<>
			{field}
			{!matches.length && (
				<p className="ds-muted text-center">No matching files</p>
			)}
			{matches.length > 0 && (
				<table
					className="fv-table"
					aria-label="Files"
					onKeyDown={(e) => moveFileFocus(e, ".fv-row")}
				>
					<colgroup>
						<col />
						<col className="fv-col-type" />
						{marks && <col className="fv-col-changes" />}
					</colgroup>
					<thead>
						<tr>
							<th scope="col">Name</th>
							<th scope="col">Type</th>
							{marks && <th scope="col">Changes</th>}
						</tr>
					</thead>
					<tbody>
						{matches.map((e) => {
							const open = () =>
								navigate(fileRoute(agentId, e.path), { replace });
							return (
								// The name button is the control; a click on the rest of
								// the row is a shortcut for the mouse.
								<tr
									key={e.path}
									onClick={(ev) => {
										if (!(ev.target as HTMLElement).closest("button")) open();
									}}
								>
									<td>
										<Btn cls="fv-row" onClick={open}>
											<EntryIcon e={e} />
											<span className="ds-ellipsis min-w-0">{e.name}</span>
											<SecretMark e={e} />
										</Btn>
									</td>
									<td>{typeLabel(e)}</td>
									{marks && (
										<td>
											<ChangeCell
												mark={marks.get(e.path)}
												exact={!changes?.truncated}
											/>
										</td>
									)}
								</tr>
							);
						})}
					</tbody>
				</table>
			)}
			{t.truncated && (
				<p className="ds-muted py-3 px-2 m-0" role="note">
					{truncatedNote(t.entries.length)}
				</p>
			)}
		</>
	);
}

export const SecretMark = ({ e }: { e: FileEntry }) =>
	e.kind === "file" && maySecret(e.name) ? (
		<span className="fv-lock" title="May hold secrets">
			<LockIcon aria-hidden="true" />
			<span className="ds-sr">May hold secrets</span>
		</span>
	) : null;

export const EntryIcon = ({ e }: { e: FileEntry }) =>
	e.kind === "dir" ? (
		<FolderIcon aria-hidden="true" className="fv-icon is-dir" />
	) : (
		<FileIcon aria-hidden="true" className="fv-icon" />
	);

function MediaView({
	agentId,
	path,
	pdf,
	size,
}: {
	agentId: string;
	path: string;
	pdf: boolean;
	size?: number;
}) {
	const [src, setSrc] = useState<string | null>(null);
	const [failed, setFailed] = useState(false);
	useEffect(() => {
		setSrc(null);
		setFailed(false);
		const ac = new AbortController();
		let url: string | null = null;
		api
			.fileImage(agentId, path, ac.signal)
			.then((b) => {
				if (ac.signal.aborted) return;
				if (
					pdf
						? b.type !== "application/pdf"
						: !/^image\/(png|jpeg|gif|webp)$/.test(b.type)
				)
					throw new Error("File type changed");
				url = URL.createObjectURL(b);
				setSrc(url);
			})
			.catch((e) => {
				if ((e as Error).name !== "AbortError") setFailed(true);
			});
		return () => {
			ac.abort();
			if (url) URL.revokeObjectURL(url);
		};
	}, [agentId, path, pdf]);
	if (failed) return <ErrorState what="load this preview" />;
	if (!src) return <ContentSkeleton layout="preview" label="Loading preview" />;
	if (pdf)
		return (
			<DocumentCard
				doc={{
					id: path,
					name: nameOf(path),
					mediaType: "application/pdf",
					url: src,
					bytes: size,
				}}
			/>
		);
	return (
		<div className="flex justify-center py-3">
			<img
				src={src}
				alt={nameOf(path)}
				className="max-w-full h-auto rounded-md border border-[var(--ds-border)] bg-[var(--ds-surface)]"
			/>
		</div>
	);
}

export function FileBody({
	agentId,
	path,
	line,
	content,
	isError,
	error,
	onRetry,
	onReveal,
	secret,
}: {
	agentId: string;
	path: string;
	line: number | undefined;
	content: FileContent | undefined;
	isError: boolean;
	error?: unknown;
	onRetry?: () => unknown;
	onReveal: () => void;
	secret?: (onReveal: () => void) => ReactNode;
}) {
	if (isError && !content)
		return <ErrorState what="read this file" error={error} onRetry={onRetry} />;
	if (!content) return <ContentSkeleton layout="code" label="Loading file" />;
	if (!content.available)
		return <EmptyState text={unavailableText(content.reason)} />;
	const size = formatBytes(content.size ?? 0);
	if (content.kind === "image" || content.kind === "pdf")
		return (
			<MediaView
				key={path}
				agentId={agentId}
				path={path}
				pdf={content.kind === "pdf"}
				size={content.size}
			/>
		);
	if (content.kind === "binary")
		return <EmptyState text={`Cannot show binary file (${size}).`} />;
	if (content.kind === "sensitive" && secret) return secret(onReveal);
	if (content.kind === "sensitive")
		return (
			<div
				className="fv-secret ds-card ds-stack items-start gap-2.5 m-4 px-3.5 py-3 text-sm [&_p]:m-0 [&_p]:text-[var(--ds-text-2)]"
				role="status"
			>
				<p>
					<strong className="text-[var(--ds-text)]">
						This file may hold secrets
					</strong>{" "}
					such as keys, tokens or passwords that will appear on screen.
				</p>
				<Btn cls="ds-btn ds-focus-ring" onClick={onReveal}>
					Show
				</Btn>
			</div>
		);
	if (content.kind === "too_large")
		return <EmptyState text={`This image is too large to show (${size}).`} />;
	return (
		<div className="fv-text [&_.ds-code-line.fv-hl]:bg-[var(--ds-surface-active)]">
			{content.truncated && (
				<p className="ds-muted pb-2 m-0" role="status">
					Showing the first 1 MB of {size}.
				</p>
			)}
			<FileReader
				key={`${agentId}:${path}`}
				agentId={agentId}
				path={path}
				text={content.text ?? ""}
				size={content.size ?? 0}
				line={line}
				hash={content.hash}
				truncated={content.truncated}
			/>
		</div>
	);
}

function withOnPath(
	entries: FileEntry[],
	folder: string,
	current: string,
	currentIsDir: boolean,
): FileEntry[] {
	const lead = folder ? `${folder}/` : "";
	if (!current?.startsWith(lead)) return entries;
	const rest = current.slice(lead.length);
	const name = rest.split("/")[0];
	if (!name || entries.some((e) => e.name === name)) return entries;
	const kind = rest.includes("/") || currentIsDir ? "dir" : "file";
	return [...entries, { name, path: lead + name, kind }];
}

function TreeFolder({
	agentId,
	path,
	current,
	currentIsDir,
	depth,
}: Omit<TreeP, "e"> & { path: string }) {
	const query = useTree(agentId, path);
	if (query.isPending)
		return (
			<ContentSkeleton
				layout="rows"
				label="Loading tree"
				rowClass="fv-node pl-7"
			/>
		);
	const t = query.data;
	if (!t?.available) return null;
	return (
		<ul
			className="list-none m-0 p-0"
			aria-label={depth ? undefined : "Folder tree"}
		>
			{withOnPath(t.entries, path, current, currentIsDir).map((e) => (
				<TreeRow
					key={e.path}
					agentId={agentId}
					e={e}
					current={current}
					currentIsDir={currentIsDir}
					depth={depth}
				/>
			))}
		</ul>
	);
}

function TreeRow({ agentId, e, current, currentIsDir, depth }: TreeP) {
	const onPath = current === e.path || current.startsWith(`${e.path}/`);
	const [open, setOpen] = useState(onPath);
	useEffect(() => {
		if (onPath) setOpen(true);
	}, [onPath]);
	const dir = e.kind === "dir";
	return (
		<li>
			<Btn
				cls={`fv-node${current === e.path ? " is-current" : ""}`}
				aria-expanded={dir ? open : undefined}
				aria-current={current === e.path ? "page" : undefined}
				style={{ paddingInlineStart: 8 + depth * 14 }}
				onClick={() =>
					dir
						? setOpen(!open)
						: navigate(fileRoute(agentId, e.path), { replace: true })
				}
			>
				{dir ? (
					<ChevronRightIcon
						aria-hidden="true"
						className={`fv-chev${open ? " is-open" : ""}`}
					/>
				) : (
					<span className="size-3.5 flex-none" />
				)}
				<EntryIcon e={e} />
				<span className="ds-ellipsis min-w-0">{e.name}</span>
			</Btn>
			{dir && open && (
				<TreeFolder
					agentId={agentId}
					path={e.path}
					current={current}
					currentIsDir={currentIsDir}
					depth={depth + 1}
				/>
			)}
		</li>
	);
}

export function FilesDesktop(props: PageProps) {
	const { agentId, path, line, agent, content, isDir, reveal } =
		useTarget(props);
	const row = findAgent(agentId.split("/sub:")[0] ?? agentId);
	const who = (agent as { name?: string } | undefined)?.name ?? row?.name;
	const owner = [who, row?.machine].filter(Boolean).join(" on ");
	return (
		<main
			className="fv flex flex-col min-h-0 flex-1 h-full text-[var(--ds-text)] font-sans [&_.ds-code-line]:scroll-my-24"
			aria-label="Files"
		>
			<PageHeader
				title="Files"
				subtitle={owner || undefined}
				onClose={() => closeFileViewer(agentId)}
				closeLabel="Close file viewer"
				actions={
					<Actions
						agentId={agentId}
						agent={agent}
						path={path}
						content={isDir ? undefined : content.data}
					/>
				}
			/>
			<div className="fv-head flex items-center min-w-0 py-1.5 px-4 border-b border-[var(--ds-border)]">
				<Breadcrumb agentId={agentId} agent={agent} path={path} replace />
			</div>
			<div className="flex flex-1 min-h-0 min-w-0">
				<aside
					className="w-[clamp(180px,24%,260px)] flex-none overflow-x-hidden overflow-y-auto border-r border-[var(--ds-border)] bg-[var(--ds-bg-sunken,var(--ds-bg))] py-2"
					onKeyDown={(e) => moveFileFocus(e, ".fv-node", true)}
				>
					<TreeFolder
						agentId={agentId}
						path=""
						current={path}
						currentIsDir={isDir}
						depth={0}
					/>
				</aside>
				<section
					className="flex-1 min-w-0 overflow-x-hidden overflow-y-auto px-4 py-3"
					aria-label={isDir ? "Folder" : "File"}
				>
					{isDir ? (
						<FolderList
							key={path}
							agentId={agentId}
							agent={agent}
							path={path}
							replace
						/>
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
						/>
					)}
				</section>
			</div>
		</main>
	);
}

export default FilesDesktop;
