import type { ChangeStatus, FileEntry } from "../../api/types.ts";
import { plural } from "../../lib/format.ts";

/** What the folder table says about one entry in its Changes column. */
export type ChangeMark =
	| { kind: "file"; status: ChangeStatus }
	| { kind: "dir"; count: number };

const clean = (p: string) => p.replace(/\/+$/, "");

/**
 * Changed files are named from the top of the repository; folder entries are
 * named from the agent's folder. This gives the part between the two ("" when
 * they are the same folder, "web/" when the agent works in `web`), or null
 * when the agent's folder is not inside the repository.
 */
export function repoLead(
	root: string | null | undefined,
	cwd: string | null | undefined,
): string | null {
	if (!root || !cwd) return null;
	const [r, c] = [clean(root), clean(cwd)];
	if (c === r) return "";
	return c.startsWith(`${r}/`) ? `${c.slice(r.length + 1)}/` : null;
}

/** The change mark of each entry that has one, by entry path. */
export function changeMarks(
	entries: readonly FileEntry[],
	changed: readonly { path: string; status: ChangeStatus }[],
	lead: string,
): Map<string, ChangeMark> {
	const marks = new Map<string, ChangeMark>();
	if (!changed.length) return marks;
	const status = new Map(changed.map((f) => [f.path, f.status]));
	for (const e of entries) {
		const full = lead + e.path;
		if (e.kind === "file") {
			const s = status.get(full);
			if (s) marks.set(e.path, { kind: "file", status: s });
			continue;
		}
		const under = `${full}/`;
		let count = 0;
		for (const f of changed) if (f.path.startsWith(under)) count++;
		if (count) marks.set(e.path, { kind: "dir", count });
	}
	return marks;
}

/** "Folder", "TSX file", or "File" for a name with no extension. */
export function typeLabel(e: FileEntry): string {
	if (e.kind === "dir") return "Folder";
	// A leading dot makes a hidden file (".env.local"), not a file type.
	const dot = e.name.startsWith(".") ? -1 : e.name.lastIndexOf(".");
	const ext = dot > 0 ? e.name.slice(dot + 1) : "";
	return /^[a-z0-9]{1,8}$/i.test(ext) ? `${ext.toUpperCase()} file` : "File";
}

/** The file list has no "next page": say how many are shown and why. */
export const truncatedNote = (shown: number) =>
	`Showing the first ${plural(shown, "item")}. Pulsar lists no more than that for one folder; open a subfolder to see its files.`;
