/**
 * The file viewer (`#/file/<agent>?path=<path>&line=<n>`): read-only files of
 * an agent's folder. Desktop: the main pane, a folder tree beside the open
 * file. Phone: a pushed page per folder or file. Text is highlighted (no
 * highlighting past 256 KB), images are shown, other files are described.
 * "Copy path" copies the full path; "Open in Changes" shows when the file
 * has uncommitted changes.
 */
import { useQuery } from "@tanstack/react-query";
import {
	ChevronRightIcon,
	CopyIcon,
	FileDiffIcon,
	FileIcon,
	FolderIcon,
	XIcon,
} from "lucide-react";
import { type ReactNode, useEffect, useState } from "react";
import { api } from "../../api/client.ts";
import type { FileContent, FileEntry } from "../../api/types.ts";
import { useChangesPeek } from "../../changes/data.ts";
import { queryClient, useLiveEvent } from "../../data/hooks.ts";
import { useAgent, useSubagent } from "../../data/index.ts";
import { humanSize as formatBytes } from "../../lib/attachments.ts";
import { fileRoute } from "../../lib/file-links.ts";
import type { PageProps } from "../../lib/registry.tsx";
import { backBy, navigate, stack } from "../../lib/router.ts";
import { findAgent } from "../../lib/store.ts";
import { toast } from "../../lib/toast.ts";
import { DocumentCard } from "../../session/media.tsx";
import { useGitStatus } from "../git/run.ts";
import { FileReader } from "./FileReader.tsx";
import { moveFileFocus } from "./file-keys.ts";
import "./files.css";

/**
 * Fallback re-read of the open folder and file (ms). `git` notices cover
 * what git sees (tracked and untracked files); ignored files (build output)
 * send none.
 */
const POLL_MS = 30_000;

/**
 * Keeps the open folder and file live: the agent's git status is watched
 * (its `git` subscription), and each `git` notice for the agent re-reads
 * what is shown.
 */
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
			// A shown secret is not kept once its page closes.
			...(reveal ? { gcTime: 0 } : {}),
			retry: false,
		},
		queryClient,
	);

/** What the route names: the agent, the path, and the line to show. */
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
	// Show for a secret-looking file: this file only, until the page changes.
	const [shown, setShown] = useState<string | null>(null);
	const key = `${agentId}\u0000${path}`;
	const content = useContent(agentId, path, shown === key);
	const reveal = () => setShown(key);
	// Leaving the file hides it again (the desktop page stays mounted).
	useEffect(() => () => setShown(null), [key]);
	// A path that is a folder: list it.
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

export function useChangedFile(
	agentId: string,
	agent: FileWorkspace | undefined,
	content: FileContent | undefined,
) {
	const repoPath = content?.available ? content.repoPath : null;
	const canRead =
		agent &&
		!agent.archived &&
		(!agentId.includes("/sub:") || agent.canReadChanges);
	const changes = useChangesPeek(repoPath && canRead ? agentId : "").data;
	return repoPath &&
		changes?.available &&
		changes.files.some((f) => f.path === repoPath)
		? repoPath
		: null;
}

export const nameOf = (p: string) => p.split("/").pop() ?? p;

export function fullPath(
	agent: FileWorkspace | undefined,
	path: string,
): string {
	const cwd = agent?.cwd;
	if (!cwd || !path) return cwd || path;
	return `${cwd.replace(/\/+$/, "")}/${path}`;
}

/** Copies a path and says so. */
export async function copyPath(path: string): Promise<void> {
	try {
		await navigator.clipboard.writeText(path);
		toast("Path copied", { tone: "success", description: path });
	} catch {
		toast("Couldn't copy the path", { tone: "error" });
	}
}

export function unavailableText(reason: string | undefined): string {
	switch (reason) {
		case "workspace_missing":
			return "The workspace folder is no longer on this machine.";
		case "no_cwd":
			return "This agent has no folder.";
		case "refused":
			return "Files in .git aren't shown.";
		case "unsupported":
			return "That machine runs an older Pulsar. Update it to browse files.";
		case "unavailable":
			return "Couldn't read this folder. Try again.";
		default:
			return "This file isn't in the agent's folder.";
	}
}

// ------------------------------------------------------------------ pieces

/** The path as links: the agent's folder name, then each folder. */
export function Breadcrumb({
	agentId,
	agent,
	path,
	replace,
}: {
	agentId: string;
	agent: FileWorkspace | undefined;
	path: string;
	replace: boolean;
}) {
	const segs = path ? path.split("/") : [];
	const top =
		agent?.cwd?.split("/").filter(Boolean).pop() ??
		findAgent(agentId)?.name ??
		"Folder";
	return (
		<nav
			className="fv-crumbs flex items-center flex-wrap gap-0.5 min-w-0 flex-1 text-[13px]"
			aria-label="Path"
		>
			<button
				type="button"
				className="fv-crumb"
				onClick={() => navigate(fileRoute(agentId, ""), { replace })}
			>
				{top}
			</button>
			{segs.map((s, i) => {
				const to = segs.slice(0, i + 1).join("/");
				const last = i === segs.length - 1;
				return (
					<span key={to} className="inline-flex items-center gap-0.5 min-w-0">
						<ChevronRightIcon
							className="size-3.5 text-[var(--ds-text-2)] flex-none"
							aria-hidden="true"
						/>
						{last ? (
							<span className="fv-crumb is-current" aria-current="page">
								{s}
							</span>
						) : (
							<button
								type="button"
								className="fv-crumb"
								onClick={() => navigate(fileRoute(agentId, to), { replace })}
							>
								{s}
							</button>
						)}
					</span>
				);
			})}
		</nav>
	);
}

export function CloseFileViewer({ agentId }: { agentId: string }) {
	function close() {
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
	return (
		<button
			type="button"
			className="ds-btn fv-close size-[30px] p-0 ds-focus-ring"
			onClick={close}
			aria-label="Close file viewer"
			title="Close file viewer"
		>
			<XIcon aria-hidden="true" />
		</button>
	);
}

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
				<button
					type="button"
					className="ds-btn ds-focus-ring"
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
				</button>
			)}
			<button
				type="button"
				className="ds-btn ds-focus-ring"
				onClick={() => void copyPath(fullPath(agent, path))}
			>
				<CopyIcon aria-hidden="true" />
				Copy path
			</button>
		</div>
	);
}

/** Shared empty/loading/error view for folder trees (desktop + phone). */
export function FolderPlaceholder({
	isError,
	tree,
}: {
	isError: boolean;
	tree: import("../../api/types.ts").FileTree | undefined;
}) {
	if (isError)
		return (
			<p className="ds-empty text-left p-4 m-0" role="alert">
				Couldn't read this folder.
			</p>
		);
	if (!tree)
		return (
			<div className="min-h-[120px]" aria-busy="true">
				<span className="ds-sr">Loading folder</span>
			</div>
		);
	if (!tree.available)
		return (
			<p className="ds-empty text-left p-4 m-0" role="status">
				{tree.reason === "not_found"
					? "This folder isn't in the agent's folder."
					: unavailableText(tree.reason)}
			</p>
		);
	if (!tree.entries.length)
		return (
			<p className="ds-empty text-left p-4 m-0" role="status">
				This folder is empty.
			</p>
		);
	return null;
}

/** One folder's entries; a click opens a folder or file. */
function FolderList({
	agentId,
	path,
	replace,
}: {
	agentId: string;
	path: string;
	replace: boolean;
}) {
	const q = useTree(agentId, path);
	const t = q.data;
	const empty = FolderPlaceholder({ isError: q.isError, tree: t });
	if (empty || !t) return empty;
	return (
		<>
			<ul
				className="list-none m-0 p-0"
				aria-label="Files"
				onKeyDown={(e) => moveFileFocus(e, ".fv-row")}
			>
				{t!.entries.map((e) => (
					<li key={e.path}>
						<button
							type="button"
							className="fv-row"
							onClick={() => navigate(fileRoute(agentId, e.path), { replace })}
						>
							<EntryIcon e={e} />
							<span className="ds-ellipsis">{e.name}</span>
						</button>
					</li>
				))}
			</ul>
			{t.truncated && (
				<p className="ds-muted p-4 m-0">
					Showing the first {t.entries.length} entries.
				</p>
			)}
		</>
	);
}

export const EntryIcon = ({ e }: { e: FileEntry }) =>
	e.kind === "dir" ? (
		<FolderIcon aria-hidden="true" className="fv-icon is-dir" />
	) : (
		<FileIcon aria-hidden="true" className="fv-icon" />
	);

/** An image file's bytes as a blob: URL (they need this tab's headers). */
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
	if (failed)
		return (
			<p className="ds-empty text-left p-4 m-0" role="alert">
				Couldn't load this preview.
			</p>
		);
	if (!src)
		return (
			<div className="min-h-[120px]" aria-busy="true">
				<span className="ds-sr">Loading preview</span>
			</div>
		);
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

/** The open file: text, image, or what it is. */
export function FileBody({
	agentId,
	path,
	line,
	content,
	isError,
	onReveal,
	secret,
}: {
	agentId: string;
	path: string;
	line: number | undefined;
	content: FileContent | undefined;
	isError: boolean;
	onReveal: () => void;
	/** The phone's own Show gate (Konsta), in place of the desktop's. */
	secret?: (onReveal: () => void) => ReactNode;
}) {
	if (isError)
		return (
			<p className="ds-empty text-left p-4 m-0" role="alert">
				Couldn't read this file.
			</p>
		);
	if (!content)
		return (
			<div className="min-h-[120px]" aria-busy="true">
				<span className="ds-sr">Loading file</span>
			</div>
		);
	if (!content.available)
		return (
			<p className="ds-empty text-left p-4 m-0" role="status">
				{unavailableText(content.reason)}
			</p>
		);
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
		return (
			<p className="ds-empty text-left p-4 m-0" role="status">
				Binary file ({size}). Not shown.
			</p>
		);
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
					(keys, tokens or passwords). Showing it puts them on this screen.
				</p>
				<button
					type="button"
					className="ds-btn ds-focus-ring"
					onClick={onReveal}
				>
					Show
				</button>
			</div>
		);
	if (content.kind === "too_large")
		return (
			<p className="ds-empty text-left p-4 m-0" role="status">
				This image is too large to show ({size}).
			</p>
		);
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

/** The desktop's folder tree: folders open in place, files open on the right. */
/**
 * A folder's entries plus the step toward the open path when the listing
 * leaves it out (git ignores it, and an agent linked to it).
 */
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
}: {
	agentId: string;
	path: string;
	current: string;
	currentIsDir: boolean;
	depth: number;
}) {
	const q = useTree(agentId, path);
	const t = q.data;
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

function TreeRow({
	agentId,
	e,
	current,
	currentIsDir,
	depth,
}: {
	agentId: string;
	e: FileEntry;
	current: string;
	currentIsDir: boolean;
	depth: number;
}) {
	const onPath = current === e.path || current.startsWith(`${e.path}/`);
	const [open, setOpen] = useState(onPath);
	useEffect(() => {
		if (onPath) setOpen(true);
	}, [onPath]);
	const dir = e.kind === "dir";
	return (
		<li>
			<button
				type="button"
				className={`fv-node${current === e.path ? " is-current" : ""}`}
				aria-expanded={dir ? open : undefined}
				aria-current={current === e.path ? "page" : undefined}
				style={{ paddingInlineStart: 8 + depth * 14 }}
				onClick={() => {
					if (dir) setOpen(!open);
					else navigate(fileRoute(agentId, e.path), { replace: true });
				}}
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
				<span className="ds-ellipsis">{e.name}</span>
			</button>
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

// ------------------------------------------------------------------ pages

/** The desktop's main pane; the shell's Esc goes back. */
export function FilesDesktop(props: PageProps) {
	const { agentId, path, line, agent, content, isDir, reveal } =
		useTarget(props);
	return (
		<main
			className="fv flex flex-col min-h-0 flex-1 h-full text-[var(--ds-text)] font-sans [&_.ds-code-line]:scroll-my-24"
			aria-label="Files"
		>
			<header className="fv-head flex items-center flex-wrap gap-x-3 gap-y-2 py-2.5 px-4 border-b border-[var(--ds-border)]">
				<Breadcrumb agentId={agentId} agent={agent} path={path} replace />
				<Actions
					agentId={agentId}
					agent={agent}
					path={path}
					content={isDir ? undefined : content.data}
				/>
				<CloseFileViewer agentId={agentId} />
			</header>
			<div className="flex flex-1 min-h-0">
				<aside
					className="w-[260px] flex-none overflow-auto border-r border-[var(--ds-border)] bg-[var(--ds-bg-sunken,var(--ds-bg))] py-2"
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
					className="flex-1 min-w-0 overflow-auto px-4 py-3"
					aria-label={isDir ? "Folder" : "File"}
				>
					{isDir ? (
						<FolderList agentId={agentId} path={path} replace />
					) : (
						<FileBody
							agentId={agentId}
							path={path}
							line={line}
							content={content.data}
							isError={content.isError}
							onReveal={reveal}
						/>
					)}
				</section>
			</div>
		</main>
	);
}

export default FilesDesktop;
