import type * as W from "../../src/http/wire.ts";
import { type MockAgent, README_POOL } from "./data.ts";

interface MockFile {
	file: Omit<W.ChangedFile, "key">;
	patch: string | null;
	tooLarge?: boolean;
	committed?: boolean;
	rev: number;
}

const PATCHES = {
	auth: `diff --git a/src/auth/refresh.ts b/src/auth/refresh.ts\nindex 3f2a1c0..9b7e4d2\n--- a/src/auth/refresh.ts\n+++ b/src/auth/refresh.ts\n@@ -1,9 +1,10 @@\n import { Mutex } from "../util/mutex.ts";\n import type { Session } from "./session.ts";\n\n-let refreshing: Promise<Session> | null = null;\n+const lock = new Mutex();\n\n /** Refreshes the session's token once, however many callers race. */\n export async function refresh(session: Session): Promise<Session> {\n-\tif (refreshing) return refreshing;\n-\trefreshing = doRefresh(session).finally(() => (refreshing = null));\n-\treturn refreshing;\n+\treturn lock.run(async () => {\n+\t\tif (!session.expired()) return session;\n+\t\treturn doRefresh(session);\n+\t});\n }\n@@ -40,7 +41,7 @@ async function doRefresh(session: Session): Promise<Session> {\n \tconst res = await fetch("/oauth/token", {\n \t\tmethod: "POST",\n \t\tbody: new URLSearchParams({ grant_type: "refresh_token" }),\n-\t\tcredentials: "same-origin",\n+\t\tcredentials: "include",\n \t});\n \tif (!res.ok) throw new RefreshError(res.status);\n \treturn session.with(await res.json());\n`,
	test: `diff --git a/test/refresh.test.ts b/test/refresh.test.ts\nnew file mode 100644\n--- /dev/null\n+++ b/test/refresh.test.ts\n@@ -0,0 +1,12 @@\n+import { expect, test } from "bun:test";\n+import { refresh } from "../src/auth/refresh.ts";\n+import { fakeSession } from "./helpers.ts";\n+\n+test("concurrent refreshes share one request", async () => {\n+\tconst s = fakeSession({ expired: true });\n+\tconst [a, b] = await Promise.all([refresh(s), refresh(s)]);\n+\texpect(a).toBe(b);\n+\texpect(s.requests).toBe(1);\n+});\n+\n+test.todo("a failed refresh releases the lock");\n`,
	old: `diff --git a/docs/old-auth.md b/docs/old-auth.md\ndeleted file mode 100644\n--- a/docs/old-auth.md\n+++ /dev/null\n@@ -1,3 +1,0 @@\n-# Token refresh (old)\n-\n-Callers must hold the global refresh flag.\n`,
	rename: `diff --git a/src/util/lock.ts b/src/util/mutex.ts\nsimilarity index 92%\nrename from src/util/lock.ts\nrename to src/util/mutex.ts\n--- a/src/util/lock.ts\n+++ b/src/util/mutex.ts\n@@ -1,4 +1,4 @@\n-export class Lock {\n+export class Mutex {\n \tprivate tail: Promise<unknown> = Promise.resolve();\n \trun<T>(fn: () => Promise<T>): Promise<T> {\n \t\tconst next = this.tail.then(fn);\n`,
	notes: `diff --git a/NOTES.md b/NOTES.md\nnew file mode 100644\n--- /dev/null\n+++ b/NOTES.md\n@@ -0,0 +1,3 @@\n+# fix-1378\n+\n+- [x] serialize refreshes behind one mutex\n`,
	changelog: `diff --git a/CHANGELOG.md b/CHANGELOG.md\nindex 1111111..2222222 100644\n--- a/CHANGELOG.md\n+++ b/CHANGELOG.md\n@@ -1,4 +1,6 @@\n # Changelog\n\n ## Unreleased\n+\n+- Fixed: concurrent token refreshes no longer log users out (#1378).\n\n`,
};

function mockFile(
	path: string,
	status: W.ChangedFile["status"],
	patch: string | null,
	opts: {
		oldPath?: string;
		staged?: boolean;
		unstaged?: boolean;
		binary?: boolean;
		added?: number | null;
		removed?: number | null;
		tooLarge?: boolean;
		committed?: boolean;
		rev?: number;
	} = {},
): MockFile {
	return {
		file: {
			path,
			...(opts.oldPath ? { oldPath: opts.oldPath } : {}),
			status,
			staged: opts.staged ?? false,
			unstaged: opts.unstaged ?? true,
			binary: opts.binary ?? false,
			added: opts.added === undefined ? 0 : opts.added,
			removed: opts.removed === undefined ? 0 : opts.removed,
		},
		patch,
		...(opts.tooLarge ? { tooLarge: true } : {}),
		...(opts.committed ? { committed: true } : {}),
		rev: opts.rev ?? 0,
	};
}

const authFiles = (): MockFile[] => [
	mockFile("src/auth/refresh.ts", "modified", PATCHES.auth, {
		added: 6,
		removed: 4,
	}),
	mockFile("test/refresh.test.ts", "added", PATCHES.test, {
		staged: true,
		unstaged: false,
		added: 12,
	}),
	mockFile("docs/old-auth.md", "deleted", PATCHES.old, { removed: 3 }),
	mockFile("src/util/mutex.ts", "renamed", PATCHES.rename, {
		oldPath: "src/util/lock.ts",
		staged: true,
		unstaged: false,
		added: 1,
		removed: 1,
	}),
	mockFile("NOTES.md", "untracked", PATCHES.notes, { added: 3 }),
	mockFile("assets/logo.png", "modified", null, {
		binary: true,
		added: null,
		removed: null,
	}),
	mockFile("fixtures/recording.json", "modified", null, {
		added: 18_211,
		removed: 17_904,
		tooLarge: true,
	}),
	mockFile("CHANGELOG.md", "modified", PATCHES.changelog, {
		unstaged: false,
		added: 2,
		committed: true,
	}),
];

const state = new Map<string, MockFile[] | "not_a_repo">();
function filesOf(a: MockAgent): MockFile[] | "not_a_repo" {
	let s = state.get(a.id);
	if (!s) {
		s = a.id.endsWith("/sub:ses_mockkid")
			? [
					mockFile(
						"src/auth/refresh.ts",
						"modified",
						"--- a/src/auth/refresh.ts\n+++ b/src/auth/refresh.ts\n@@ -1 +1 @@\n-return stale;\n+return childResult;\n",
						{ unstaged: false, added: 1, removed: 1, rev: 1 },
					),
				]
			: a.name === "apparish-auth"
				? authFiles().filter(
						(f) => !(README_POOL && f.file.path === "fixtures/recording.json"),
					)
				: a.name === "omp@apparish"
					? "not_a_repo"
					: [];
		state.set(a.id, s);
	}
	return s;
}
export const resetChanges = () => state.clear();
const keyOf = (f: MockFile, mode: W.ChangesMode) =>
	`${mode}:${f.file.path}:${f.rev}`;

export function changesSummary(
	a: MockAgent,
	mode: W.ChangesMode,
): W.ChangesSummary {
	const s = filesOf(a);
	const base = {
		agent: a.id,
		...(a.id.includes("/sub:") && { recordedChild: a.id }),
		mode,
		repo: a.project,
		root: `~/Projects/${a.project}`,
		branch: a.branch,
		head: "9b7e4d2c1a0f",
		upstream: a.branch
			? { ref: `origin/${a.branch}`, ahead: 1, behind: 0 }
			: null,
		base: { ref: "origin/main", ahead: 1, behind: 3, mergeBase: "1111111" },
	};
	if (s === "not_a_repo")
		return {
			...base,
			available: false,
			reason: "not_a_repo",
			repo: null,
			root: null,
			branch: null,
			head: null,
			upstream: null,
			base: null,
			files: [],
			total: 0,
			truncated: false,
			added: 0,
			removed: 0,
			stamp: "not_a_repo",
		};
	const files = s
		.filter((f) => mode === "base" || !f.committed)
		.map((f) => ({ ...f.file, key: keyOf(f, mode) }));
	return {
		...base,
		available: true,
		hasChanges: s.length > 0,
		files,
		total: files.length,
		truncated: false,
		added: files.reduce((n, f) => n + (f.added ?? 0), 0),
		removed: files.reduce((n, f) => n + (f.removed ?? 0), 0),
		stamp: files.map((f) => f.key).join("|") || "clean",
	};
}

export function changeFile(
	a: MockAgent,
	mode: W.ChangesMode,
	path: string,
): W.FileDiff | null {
	const s = filesOf(a);
	if (s === "not_a_repo") return null;
	const f = s.find(
		(x) => x.file.path === path && (mode === "base" || !x.committed),
	);
	if (!f) return null;
	return {
		path: f.file.path,
		...(a.id.includes("/sub:") && { recordedChild: a.id }),
		...(f.file.oldPath ? { oldPath: f.file.oldPath } : {}),
		status: f.file.status,
		binary: f.file.binary,
		tooLarge: !!f.tooLarge,
		patch: f.patch,
		key: keyOf(f, mode),
	};
}

export function editChanges(a: MockAgent, path: string, line: string): boolean {
	const s = filesOf(a);
	if (s === "not_a_repo") return false;
	const f = s.find((x) => x.file.path === path);
	if (f?.patch) {
		f.patch = `${f.patch}+${line}\n`;
		f.file.added = (f.file.added ?? 0) + 1;
		f.rev++;
		return true;
	}
	s.push(
		mockFile(
			path,
			"untracked",
			`diff --git a/${path} b/${path}\nnew file mode 100644\n--- /dev/null\n+++ b/${path}\n@@ -0,0 +1 @@\n+${line}\n`,
			{ added: 1 },
		),
	);
	s.sort((x, y) => (x.file.path < y.file.path ? -1 : 1));
	return true;
}

export function commitChanges(a: MockAgent, paths: string[]): number {
	const s = filesOf(a);
	if (s === "not_a_repo") return 0;
	let n = 0;
	for (const f of s)
		if (!f.committed && paths.includes(f.file.path)) {
			f.committed = true;
			f.rev++;
			n++;
		}
	return n;
}
