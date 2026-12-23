import { expect, test } from "bun:test";
import type { FileEntry } from "../src/api/types.ts";
import {
	changeMarks,
	repoLead,
	truncatedNote,
	typeLabel,
} from "../src/features/files/folder-rows.ts";

const file = (path: string): FileEntry => ({
	name: path.split("/").pop() ?? path,
	path,
	kind: "file",
});
const dir = (path: string): FileEntry => ({ ...file(path), kind: "dir" });

test("repoLead gives the part between the repository and the agent's folder", () => {
	expect(repoLead("/r/app", "/r/app")).toBe("");
	expect(repoLead("/r/app/", "/r/app")).toBe("");
	expect(repoLead("/r/app", "/r/app/web/src/")).toBe("web/src/");
	expect(repoLead("/r/app", "/r/apple")).toBeNull();
	expect(repoLead("/r/app", "/elsewhere")).toBeNull();
	expect(repoLead(null, "/r/app")).toBeNull();
	expect(repoLead("/r/app", null)).toBeNull();
});

test("changeMarks marks changed files and counts changes under folders", () => {
	const entries = [dir("src"), dir("docs"), file("a.ts"), file("b.ts")];
	const changed = [
		{ path: "web/a.ts", status: "modified" as const },
		{ path: "web/src/x.ts", status: "added" as const },
		{ path: "web/src/deep/y.ts", status: "untracked" as const },
		{ path: "web/srcs/z.ts", status: "deleted" as const },
		{ path: "b.ts", status: "modified" as const },
	];
	const marks = changeMarks(entries, changed, "web/");
	expect(marks.get("a.ts")).toEqual({ kind: "file", status: "modified" });
	expect(marks.get("src")).toEqual({ kind: "dir", count: 2 });
	expect(marks.has("b.ts")).toBe(false);
	expect(marks.has("docs")).toBe(false);
	expect(changeMarks(entries, [], "").size).toBe(0);
});

test("changeMarks uses entry paths below the top folder", () => {
	const marks = changeMarks(
		[file("src/auth/refresh.ts"), dir("src/auth/keys")],
		[
			{ path: "src/auth/refresh.ts", status: "modified" },
			{ path: "src/auth/keys/a.pem", status: "added" },
		],
		"",
	);
	expect(marks.get("src/auth/refresh.ts")).toEqual({
		kind: "file",
		status: "modified",
	});
	expect(marks.get("src/auth/keys")).toEqual({ kind: "dir", count: 1 });
});

test("typeLabel names folders and file types in plain words", () => {
	expect(typeLabel(dir("src"))).toBe("Folder");
	expect(typeLabel(file("src/App.tsx"))).toBe("TSX file");
	expect(typeLabel(file("README.md"))).toBe("MD file");
	expect(typeLabel(file("Makefile"))).toBe("File");
	expect(typeLabel(file(".gitignore"))).toBe("File");
	expect(typeLabel(file(".env.local"))).toBe("File");
	expect(typeLabel(file("odd.name with space"))).toBe("File");
});

test("truncatedNote says how many items are shown and why", () => {
	expect(truncatedNote(2000)).toBe(
		"Showing the first 2,000 items. Pulsar lists no more than that for one folder; open a subfolder to see its files.",
	);
});
