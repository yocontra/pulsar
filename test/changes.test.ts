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
	expect([
		s.head,
		s.upstream,
		s.ahead,
		s.behind,
		s.entries.map((e) => [e.kind, e.path, e.oldPath]),
		parseNameStatus("M\u0000a.txt\u0000R090\u0000old\u0000new x\u0000"),
		parseNumstat(
			"1\t2\ta.txt\u0000-\t-\tb.bin\u00003\t0\t\u0000old\u0000new\u0000",
		),
		newFilePatch("x", "a\nb\n", "100644"),
		newFilePatch("x", "a", "100644").includes("\\ No newline at end of file"),
		newFilePatch("x", "", "100644"),
	]).toEqual([
		"feature x",
		"origin/feature",
		2,
		1,
		[
			["changed", "dir/a file.txt", undefined],
			["renamed", "new name.txt", "old name.txt"],
			["unmerged", "conflict.txt", undefined],
			["untracked", "new\nline.txt", undefined],
		],
		[
			{ status: "modified", path: "a.txt" },
			{ status: "renamed", path: "new x", oldPath: "old" },
		],
		[
			{ path: "a.txt", added: 1, removed: 2, binary: false },
			{ path: "b.bin", added: null, removed: null, binary: true },
			{ path: "new", added: 3, removed: 0, binary: false },
		],
		"diff --git a/x b/x\nnew file mode 100644\n--- /dev/null\n+++ b/x\n@@ -0,0 +1,2 @@\n+a\n+b\n",
		true,
		"diff --git a/x b/x\nnew file mode 100644\n",
	]);
});

describe("readChanges & remote fallback", () => {
	test("modified, staged, deleted, renamed, binary, unicode, ignored & stamps", async () => {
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

		const { summary } = await readChanges(d, "worktree", "user"),
			by = new Map(summary.files.map((f) => [f.path, f]));
		expect([
			summary.available,
			summary.branch,
			/^[0-9a-f]{12}$/.test(summary.head!),
			[...by.keys()].sort(),
		]).toEqual([
			true,
			"main",
			true,
			[
				"a.txt",
				"bin.dat",
				"gone.txt",
				"new name.txt",
				"staged.txt",
				"sub dir/ünï.txt",
			],
		]);
		expect([
			by.get("a.txt"),
			by.get("staged.txt"),
			by.get("gone.txt"),
			by.get("new name.txt"),
			by.get("bin.dat"),
			by.get("sub dir/ünï.txt"),
		]).toMatchObject([
			{ status: "modified", added: 1, staged: false, unstaged: true },
			{ status: "added", staged: true, unstaged: false },
			{ status: "deleted", removed: 1 },
			{ status: "renamed", oldPath: "old name.txt", staged: true },
			{ binary: true, added: null },
			{ status: "untracked", added: 2 },
		]);
		expect([
			await readFileDiff(d, "worktree", "secret.env", "user"),
			await readFileDiff(d, "worktree", "ignored/x.txt", "user"),
			(await readFileDiff(d, "worktree", "a.txt", "user"))?.patch?.includes(
				"+four",
			),
			(
				await readFileDiff(d, "worktree", "sub dir/ünï.txt", "user")
			)?.patch?.includes("+++ b/sub dir/ünï.txt"),
			(
				await readFileDiff(d, "worktree", "new name.txt", "user")
			)?.patch?.includes("rename from old name.txt"),
			(await readFileDiff(d, "worktree", "bin.dat", "user"))?.patch,
			(await readFileDiff(d, "worktree", "gone.txt", "user"))?.patch?.includes(
				"-bye",
			),
		]).toEqual([null, null, true, true, true, null, true]);

		const first = (await readChanges(d, "worktree", "background")).summary;
		expect((await readChanges(d, "worktree", "background")).summary.stamp).toBe(
			first.stamp,
		);
		appendFileSync(join(d, "a.txt"), "five\n");
		const later = new Date(Date.now() + 5000);
		utimesSync(join(d, "a.txt"), later, later);
		const next = (await readChanges(d, "worktree", "background")).summary;
		expect([
			next.stamp !== first.stamp,
			next.files[0]!.key !== first.files[0]!.key,
			next.files[0]!.added,
		]).toEqual([true, true, 2]);
	});

	test("caps, budgets, symlinks, non-repo/detached/empty, base mode, 500-limit & RemoteChangesReader", async () => {
		const d = repo();
		writeFileSync(join(d, "a.txt"), "x".repeat(MAX_DIFF_BYTES + 10));
		writeFileSync(join(d, "huge-new.txt"), "y\n".repeat(MAX_DIFF_BYTES));
		writeFileSync(join(d, "new.bin"), Buffer.from([1, 0, 2]));
		await readChanges(d, "worktree", "user");
		expect([
			await readFileDiff(d, "worktree", "a.txt", "user"),
			await readFileDiff(d, "worktree", "huge-new.txt", "user"),
			await readFileDiff(d, "worktree", "new.bin", "user"),
		]).toMatchObject([
			{ tooLarge: true, patch: null },
			{ tooLarge: true, patch: null },
			{ binary: true, patch: null },
		]);

		const dBud = repo(),
			data = Buffer.alloc(MAX_DIFF_BYTES, 120),
			outside = tmp();
		for (let i = 0; i < 18; i++)
			writeFileSync(
				join(dBud, `entry-${String(i).padStart(2, "0")}.txt`),
				data,
			);
		writeFileSync(join(outside, "secret.txt"), "TOP SECRET\n");
		symlinkSync(join(outside, "secret.txt"), join(dBud, "link.txt"));
		symlinkSync(outside, join(dBud, "linkdir"));
		const sum = (await readChanges(dBud, "worktree", "user")).summary,
			linkDiff = await readFileDiff(dBud, "worktree", "link.txt", "user");
		expect([
			sum.files.filter((f) => f.path.startsWith("entry-")).map((f) => f.added),
			sum.files.some((f) => f.path === "link.txt"),
			sum.files.some((f) => f.path === "linkdir/secret.txt"),
			linkDiff?.patch?.includes("new file mode 120000"),
			linkDiff?.patch?.includes("TOP SECRET"),
			await insideRepo(dBud, "../x"),
			await insideRepo(dBud, "linkdir/secret.txt"),
			await readFileDiff(dBud, "worktree", "linkdir/secret.txt", "user"),
		]).toEqual([
			[...Array(16).fill(1), null, null],
			true,
			false,
			true,
			false,
			null,
			null,
			null,
		]);

		const plain = tmp(),
			dDet = repo(),
			sha = g(dDet, "rev-parse", "HEAD").trim(),
			empty = tmp();
		g(dDet, "checkout", "-q", "--detach", sha);
		appendFileSync(join(dDet, "a.txt"), "x\n");
		g(empty, "init", "-q");
		writeFileSync(join(empty, "first.txt"), "hello\n");
		const det = (await readChanges(dDet, "worktree", "user")).summary,
			fresh = (await readChanges(empty, "worktree", "user")).summary;
		expect([
			(await readChanges(plain, "worktree", "user")).summary.reason,
			det.branch,
			det.head,
			fresh.available,
			fresh.head,
			fresh.files.map((f) => [f.path, f.status]),
		]).toEqual([
			"not_a_repo",
			null,
			sha.slice(0, 12),
			true,
			null,
			[["first.txt", "untracked"]],
		]);

		const dBase = repo();
		g(dBase, "checkout", "-q", "-b", "feature");
		writeFileSync(join(dBase, "feat.txt"), "f\n");
		g(dBase, "add", "feat.txt");
		g(dBase, "commit", "-q", "-m", "feat");
		appendFileSync(join(dBase, "a.txt"), "dirty\n");
		const wt = (await readChanges(dBase, "worktree", "user")).summary,
			base = (await readChanges(dBase, "base", "user")).summary,
			lone = tmp();
		g(lone, "init", "-q", "-b", "trunk");
		writeFileSync(join(lone, "x"), "x\n");
		g(lone, "add", "x");
		g(lone, "commit", "-q", "-m", "x");
		expect([
			wt.files.map((f) => f.path),
			wt.base,
			base.mode,
			base.files.map((f) => f.path).sort(),
			(await readFileDiff(dBase, "base", "feat.txt", "user"))?.patch?.includes(
				"+f",
			),
			(await readChanges(lone, "base", "user")).summary,
		]).toMatchObject([
			["a.txt"],
			{ ref: "main", ahead: 1, behind: 0 },
			"base",
			["a.txt", "feat.txt"],
			true,
			{ available: false, reason: "no_base", branch: "trunk" },
		]);

		const dMany = repo();
		mkdirSync(join(dMany, "many"));
		for (let i = 0; i < 520; i++)
			writeFileSync(
				join(dMany, "many", `f${String(i).padStart(3, "0")}.txt`),
				"x\n",
			);
		const many = (await readChanges(dMany, "worktree", "user")).summary;
		expect([
			many.files.length,
			many.total,
			many.truncated,
			(
				await readFileDiff(dMany, "worktree", "many/f519.txt", "user")
			)?.patch?.includes("+x"),
			cachedSummaries() > 0,
		]).toEqual([500, 520, true, true, true]);

		const { RemoteChangesReader } = await import(
				"../src/federation/changes.ts"
			),
			{ RpcError } = await import("../src/rpc.ts"),
			r = new RemoteChangesReader({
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
