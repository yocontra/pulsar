import { afterAll, beforeEach, describe, expect, test } from "bun:test";
import {
	appendFileSync,
	mkdirSync,
	rmSync,
	symlinkSync,
	utimesSync,
	writeFileSync,
} from "node:fs";
import { join } from "node:path";
import {
	cachedSummaries,
	clearChangesCache,
	insideRepo,
	MAX_DIFF_BYTES,
	newFilePatch,
	parseNameStatus,
	parseNumstat,
	parseStatus,
	readChanges,
	readFileDiff,
} from "../src/changes/read.ts";
import { cleanupRepos, g, gitRepo, tmpFolder } from "./git-repo.ts";

const [tmp, repo] = [tmpFolder, gitRepo];
afterAll(cleanupRepos);
beforeEach(() => clearChangesCache());
const touchLater = (path: string, s = 5) =>
	utimesSync(
		path,
		new Date(Date.now() + s * 1000),
		new Date(Date.now() + s * 1000),
	);

test("git status/numstat/name-status & newFilePatch parsers", () => {
	const s = parseStatus(
		[
			"# branch.oid abc",
			"# branch.head feature x",
			"# branch.upstream origin/feature",
			"# branch.ab +2 -1",
			"1 .M N... 100644 100644 100644 h1 h2 dir/a file.txt",
			"2 R. N... 100644 100644 100644 h1 h2 R100 new name.txt",
			"old name.txt",
			"u UU N... 100644 100644 100644 100644 h1 h2 h3 conflict.txt",
			"? new\nline.txt",
			"",
		].join("\u0000"),
	);
	expect([s.head, s.upstream, s.ahead, s.behind]).toEqual([
		"feature x",
		"origin/feature",
		2,
		1,
	]);
	expect(s.entries.map((e) => [e.kind, e.path, e.oldPath])).toEqual([
		["changed", "dir/a file.txt", undefined],
		["renamed", "new name.txt", "old name.txt"],
		["unmerged", "conflict.txt", undefined],
		["untracked", "new\nline.txt", undefined],
	]);
	expect(
		parseNameStatus("M\u0000a.txt\u0000R090\u0000old\u0000new x\u0000"),
	).toEqual([
		{ status: "modified", path: "a.txt" },
		{ status: "renamed", path: "new x", oldPath: "old" },
	]);
	expect(
		parseNumstat(
			"1\t2\ta.txt\u0000-\t-\tb.bin\u00003\t0\t\u0000old\u0000new\u0000",
		),
	).toEqual([
		{ path: "a.txt", added: 1, removed: 2, binary: false },
		{ path: "b.bin", added: null, removed: null, binary: true },
		{ path: "new", added: 3, removed: 0, binary: false },
	]);
	expect(newFilePatch("x", "a\nb\n", "100644")).toBe(
		"diff --git a/x b/x\nnew file mode 100644\n--- /dev/null\n+++ b/x\n@@ -0,0 +1,2 @@\n+a\n+b\n",
	);
	expect(newFilePatch("x", "a", "100644")).toContain(
		"@@ -0,0 +1 @@\n+a\n\\ No newline at end of file\n",
	);
	expect(newFilePatch("x", "", "100644")).toBe(
		"diff --git a/x b/x\nnew file mode 100644\n",
	);
});

describe("readChanges & remote fallback", () => {
	test("modified, staged, deleted, renamed, binary, unicode, ignored, stamps, subfolder, base & index.lock", async () => {
		const d = repo();
		appendFileSync(join(d, "a.txt"), "four\n");
		writeFileSync(join(d, "staged.txt"), "s\n");
		g(d, "add", "staged.txt");
		rmSync(join(d, "gone.txt"));
		g(d, "mv", "old name.txt", "new name.txt");
		writeFileSync(join(d, "bin.dat"), Buffer.from([0, 9, 9, 9, 9]));
		mkdirSync(join(d, "sub dir"));
		writeFileSync(join(d, "sub dir", "ünï.txt"), "x\ny\n");
		writeFileSync(join(d, "secret.env"), "TOKEN=1\n");
		mkdirSync(join(d, "ignored"));
		writeFileSync(join(d, "ignored", "x.txt"), "no\n");

		const { summary } = await readChanges(d, "worktree", "user");
		expect([
			summary.available,
			summary.branch,
			/^[0-9a-f]{12}$/.test(summary.head!),
		]).toEqual([true, "main", true]);
		const by = new Map(summary.files.map((f) => [f.path, f]));
		expect([...by.keys()].sort()).toEqual(
			[
				"a.txt",
				"bin.dat",
				"gone.txt",
				"new name.txt",
				"staged.txt",
				"sub dir/ünï.txt",
			].sort(),
		);
		expect(by.get("a.txt")).toMatchObject({
			status: "modified",
			added: 1,
			removed: 0,
			staged: false,
			unstaged: true,
		});
		expect(by.get("staged.txt")).toMatchObject({
			status: "added",
			staged: true,
			unstaged: false,
		});
		expect(by.get("gone.txt")).toMatchObject({ status: "deleted", removed: 1 });
		expect(by.get("new name.txt")).toMatchObject({
			status: "renamed",
			oldPath: "old name.txt",
			staged: true,
		});
		expect(by.get("bin.dat")).toMatchObject({ binary: true, added: null });
		expect(by.get("sub dir/ünï.txt")).toMatchObject({
			status: "untracked",
			added: 2,
		});
		expect(summary.added).toBeGreaterThanOrEqual(4);
		expect([
			await readFileDiff(d, "worktree", "secret.env", "user"),
			await readFileDiff(d, "worktree", "ignored/x.txt", "user"),
		]).toEqual([null, null]);
		expect(
			(await readFileDiff(d, "worktree", "a.txt", "user"))?.patch,
		).toContain("+four");
		expect(
			(await readFileDiff(d, "worktree", "sub dir/ünï.txt", "user"))?.patch,
		).toContain("+++ b/sub dir/ünï.txt");
		expect(
			(await readFileDiff(d, "worktree", "new name.txt", "user"))?.patch,
		).toContain("rename from old name.txt");
		expect(await readFileDiff(d, "worktree", "bin.dat", "user")).toMatchObject({
			binary: true,
			patch: null,
		});
		expect(
			(await readFileDiff(d, "worktree", "gone.txt", "user"))?.patch,
		).toContain("-bye");

		const first = (await readChanges(d, "worktree", "background")).summary;
		expect((await readChanges(d, "worktree", "background")).summary.stamp).toBe(
			first.stamp,
		);
		appendFileSync(join(d, "a.txt"), "five\n");
		touchLater(join(d, "a.txt"));
		const next = (await readChanges(d, "worktree", "background")).summary;
		expect(next.stamp).not.toBe(first.stamp);
		expect(next.files[0]!.key).not.toBe(first.files[0]!.key);
		expect(next.files[0]!.added).toBe(2);

		mkdirSync(join(d, "deep"));
		writeFileSync(join(d, "deep", "n.txt"), "n\n");
		expect(
			(
				await readChanges(join(d, "deep"), "worktree", "user")
			).summary.files.map((f) => f.path),
		).toEqual(expect.arrayContaining(["a.txt", "deep/n.txt"]));
		expect(
			(await readFileDiff(join(d, "deep"), "worktree", "a.txt", "user"))?.patch,
		).toContain("+five");

		writeFileSync(join(d, ".git", "index.lock"), "");
		expect((await readChanges(d, "worktree", "user")).summary.available).toBe(
			true,
		);
	});

	test("caps, budgets, symlinks, non-repo/detached/empty, base mode, 500-limit & RemoteChangesReader", async () => {
		const d = repo();
		writeFileSync(join(d, "a.txt"), "x".repeat(MAX_DIFF_BYTES + 10));
		writeFileSync(join(d, "huge-new.txt"), "y\n".repeat(MAX_DIFF_BYTES));
		writeFileSync(join(d, "new.bin"), Buffer.from([1, 0, 2]));
		await readChanges(d, "worktree", "user");
		expect(await readFileDiff(d, "worktree", "a.txt", "user")).toMatchObject({
			tooLarge: true,
			patch: null,
		});
		expect(
			await readFileDiff(d, "worktree", "huge-new.txt", "user"),
		).toMatchObject({ tooLarge: true, patch: null });
		expect(await readFileDiff(d, "worktree", "new.bin", "user")).toMatchObject({
			binary: true,
			patch: null,
		});

		const dBud = repo();
		const data = Buffer.alloc(MAX_DIFF_BYTES, 120);
		for (let i = 0; i < 18; i++)
			writeFileSync(
				join(dBud, `entry-${String(i).padStart(2, "0")}.txt`),
				data,
			);
		expect(
			(await readChanges(dBud, "worktree", "user")).summary.files
				.filter((f) => f.path.startsWith("entry-"))
				.map((f) => f.added),
		).toEqual([...Array(16).fill(1), null, null]);

		const outside = tmp();
		writeFileSync(join(outside, "secret.txt"), "TOP SECRET\n");
		symlinkSync(join(outside, "secret.txt"), join(dBud, "link.txt"));
		symlinkSync(outside, join(dBud, "linkdir"));
		const linkPaths = (
			await readChanges(dBud, "worktree", "user")
		).summary.files.map((f) => f.path);
		expect([
			linkPaths.includes("link.txt"),
			linkPaths.includes("linkdir/secret.txt"),
		]).toEqual([true, false]);
		const linkDiff = await readFileDiff(dBud, "worktree", "link.txt", "user");
		expect(linkDiff?.patch).toContain("new file mode 120000");
		expect(linkDiff?.patch).toContain(`+${join(outside, "secret.txt")}`);
		expect(linkDiff?.patch).not.toContain("TOP SECRET");
		for (const bad of ["../x", "/etc/passwd", "linkdir/secret.txt"])
			expect(await insideRepo(dBud, bad)).toBeNull();
		expect([
			await readFileDiff(dBud, "worktree", "../x", "user"),
			await readFileDiff(dBud, "worktree", "linkdir/secret.txt", "user"),
		]).toEqual([null, null]);

		const plain = tmp();
		expect(
			(await readChanges(plain, "worktree", "user")).summary,
		).toMatchObject({ available: false, reason: "not_a_repo" });
		expect(
			(await readChanges(join(plain, "nope"), "worktree", "user")).summary
				.available,
		).toBe(false);

		const dDet = repo();
		const sha = g(dDet, "rev-parse", "HEAD").trim();
		g(dDet, "checkout", "-q", "--detach", sha);
		appendFileSync(join(dDet, "a.txt"), "x\n");
		const det = (await readChanges(dDet, "worktree", "user")).summary;
		expect([det.branch, det.head, det.files.map((f) => f.path)]).toEqual([
			null,
			sha.slice(0, 12),
			["a.txt"],
		]);

		const empty = tmp();
		g(empty, "init", "-q");
		writeFileSync(join(empty, "first.txt"), "hello\n");
		writeFileSync(join(empty, "staged.txt"), "s\n");
		g(empty, "add", "staged.txt");
		const fresh = (await readChanges(empty, "worktree", "user")).summary;
		expect([
			fresh.available,
			fresh.head,
			fresh.files.map((f) => [f.path, f.status]),
		]).toEqual([
			true,
			null,
			[
				["first.txt", "untracked"],
				["staged.txt", "added"],
			],
		]);
		expect(
			(await readFileDiff(empty, "worktree", "staged.txt", "user"))?.patch,
		).toContain("+s");

		const dBase = repo();
		g(dBase, "checkout", "-q", "-b", "feature");
		writeFileSync(join(dBase, "feat.txt"), "f\n");
		g(dBase, "add", "feat.txt");
		g(dBase, "commit", "-q", "-m", "feat");
		appendFileSync(join(dBase, "a.txt"), "dirty\n");
		const wt = (await readChanges(dBase, "worktree", "user")).summary;
		expect(wt.files.map((f) => f.path)).toEqual(["a.txt"]);
		expect(wt.base).toMatchObject({ ref: "main", ahead: 1, behind: 0 });
		const base = (await readChanges(dBase, "base", "user")).summary;
		expect([base.mode, base.files.map((f) => f.path).sort()]).toEqual([
			"base",
			["a.txt", "feat.txt"],
		]);
		expect(
			(await readFileDiff(dBase, "base", "feat.txt", "user"))?.patch,
		).toContain("+f");

		const lone = tmp();
		g(lone, "init", "-q", "-b", "trunk");
		writeFileSync(join(lone, "x"), "x\n");
		g(lone, "add", "x");
		g(lone, "commit", "-q", "-m", "x");
		expect((await readChanges(lone, "base", "user")).summary).toMatchObject({
			available: false,
			reason: "no_base",
			branch: "trunk",
		});

		const dMany = repo();
		mkdirSync(join(dMany, "many"));
		for (let i = 0; i < 520; i++)
			writeFileSync(
				join(dMany, "many", `f${String(i).padStart(3, "0")}.txt`),
				"x\n",
			);
		const many = (await readChanges(dMany, "worktree", "user")).summary;
		expect([many.files.length, many.total, many.truncated]).toEqual([
			500,
			520,
			true,
		]);
		expect(
			(await readFileDiff(dMany, "worktree", "many/f519.txt", "user"))?.patch,
		).toContain("+x");
		expect(cachedSummaries()).toBeGreaterThan(0);

		const { RemoteChangesReader } = await import(
			"../src/federation/changes.ts"
		);
		const { RpcError } = await import("../src/rpc.ts");
		const r = new RemoteChangesReader({
			act: async () => {
				throw new RpcError("unsupported", "unknown action changes.summary");
			},
		} as never);
		expect(await r.summary("m1/pi:x", "worktree")).toMatchObject({
			agent: "m1/pi:x",
			available: false,
			reason: "unsupported",
		});
		r.close();
	});
});
