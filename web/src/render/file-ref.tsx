import { createContext, type ReactNode, useContext } from "react";
import type { ChangesSummary } from "../api/types.ts";
import { keys } from "../data/keys.ts";
import { queryClient } from "../data/runtime.ts";
import { fileRoute, insideFolder } from "../lib/file-links.ts";
import { navigate } from "../lib/router.ts";
import { toast } from "../lib/toast.ts";

export const FileRefAgent = createContext<{
	id?: string;
	cwd?: string | null;
} | null>(null);

export function isFileHref(href: string): boolean {
	if (/^file:/i.test(href)) return true;
	if (/^[a-z][a-z0-9+.-]*:/i.test(href) || href.startsWith("//")) return false;
	return href !== "" && !href.startsWith("#") && !href.startsWith("?");
}

export function filePath(href: string): string {
	if (/^file:/i.test(href)) {
		try {
			return decodeURIComponent(new URL(href).pathname);
		} catch {
			return href.replace(/^file:\/*/i, "/");
		}
	}
	const bare = href.replace(/[?#].*$/, "");
	try {
		return decodeURIComponent(bare);
	} catch {
		return bare;
	}
}

export function fileLine(href: string): number | undefined {
	const match = /#L([1-9]\d*)(?:-L?[1-9]\d*)?$/i.exec(href);
	const line = match && Number(match[1]);
	return line && Number.isSafeInteger(line) ? line : undefined;
}

const KNOWN_FILE_EXT =
	/\.(?:ts|tsx|js|jsx|mjs|cjs|json|jsonc|md|mdx|css|scss|html?|svg|png|jpe?g|gif|webp|avif|bmp|ico|mp4|m4v|mov|webm|ogv|mp3|wav|ogg|opus|m4a|flac|aac|pdf|csv|tsv|ya?ml|toml|xml|sql|py|rs|go|rb|java|kt|swift|c|cpp|h|hpp|sh|txt|log)$/i;

export function parseInlineFileRef(
	raw: string,
): { path: string; line?: number } | null {
	const text = raw.trim();
	if (!text || text.length > 260) return null;
	if (/[\s"'`<>|;&$*?{}()[\]]/.test(text)) return null;
	if (/^[a-z][a-z0-9+.-]*:\/\//i.test(text)) return null;
	const lineMatch = /^(.*?)(?::([1-9]\d*)(?::\d+)?|#L([1-9]\d*))$/i.exec(text);
	const path = (lineMatch ? lineMatch[1]! : text).replace(/[.,;:]+$/, "");
	if (!path || path.includes("..")) return null;
	const looksLikePath = path.includes("/")
		? !path.startsWith("//") && KNOWN_FILE_EXT.test(path)
		: KNOWN_FILE_EXT.test(path);
	if (!looksLikePath) return null;
	const num = lineMatch ? Number(lineMatch[2] ?? lineMatch[3]) : NaN;
	return Number.isSafeInteger(num) && num > 0 ? { path, line: num } : { path };
}

export function resolvePath(path: string, cwd: string | null | undefined) {
	if (path.startsWith("/") || path.startsWith("~") || !cwd) return path;
	const parts = cwd.replace(/\/+$/, "").split("/");
	for (const p of path.split("/")) {
		if (p === "" || p === ".") continue;
		if (p === "..") parts.length > 1 && parts.pop();
		else parts.push(p);
	}
	return parts.join("/") || "/";
}

export function changedFile(
	path: string,
	summary: Pick<ChangesSummary, "root" | "files"> | undefined,
): string | null {
	const root = summary?.root?.replace(/\/+$/, "");
	if (!root || !path.startsWith(`${root}/`)) return null;
	const rel = path.slice(root.length + 1);
	return summary!.files.some((f) => f.path === rel) ? rel : null;
}

function summaryOf(agentId: string): ChangesSummary | undefined {
	return (
		queryClient.getQueryData<ChangesSummary>(keys.changesPeek(agentId)) ??
		queryClient.getQueryData<ChangesSummary>(keys.changes(agentId, "worktree"))
	);
}

export function FileRef({
	path,
	line,
	children,
}: {
	path: string;
	line?: number;
	children?: ReactNode;
}) {
	const agent = useContext(FileRefAgent);
	const abs = resolvePath(path, agent?.cwd);
	const id = agent?.id;
	const inside = id ? insideFolder(abs, agent?.cwd) : null;
	const rel =
		id && !(line && inside !== null) ? changedFile(abs, summaryOf(id)) : null;
	return (
		<button
			type="button"
			className="file-ref"
			title={
				rel
					? `Open ${rel} in Changes`
					: inside !== null
						? `Open ${inside || "the agent's folder"}${line ? ` at line ${line}` : ""}`
						: `Copy ${abs}`
			}
			onClick={(e) => {
				e.preventDefault();
				e.stopPropagation();
				if (id && rel) {
					navigate({ view: "changes", id, file: rel });
					return;
				}
				if (id && inside !== null) {
					navigate(fileRoute(id, inside, line));
					return;
				}
				void navigator.clipboard
					?.writeText(abs)
					.then(() => toast("Path copied", { tone: "success" }))
					.catch(() => toast("Couldn't copy the path", { tone: "error" }));
			}}
		>
			{children}
		</button>
	);
}
