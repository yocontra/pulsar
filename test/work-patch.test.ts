import { afterEach, expect, test } from "bun:test";
import { execFileSync } from "node:child_process";
import {
	existsSync,
	mkdtempSync,
	readFileSync,
	rmSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { workPatch } from "../src/service/work-patch.ts";

const dirs: string[] = [];
afterEach(() => {
	for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
});
const tmp = () => {
	const d = mkdtempSync(join(tmpdir(), "pulsar-workpatch-"));
	dirs.push(d);
	return d;
};
const git = (cwd: string, ...args: string[]) =>
	execFileSync(
		"git",
		[
			"-c",
			"user.name=t",
			"-c",
			"user.email=t@t",
			"-c",
			"commit.gpgsign=false",
			"-c",
			"core.autocrlf=false",
			...args,
		],
		{ cwd, encoding: "utf8" },
	);

test("the work travels as one patch: unpushed commits, edits, untracked and binary files, never secrets", async () => {
	const origin = tmp();
	git(origin, "init", "-q", "--bare", "-b", "main");
	const src = tmp();
	git(src, "clone", "-q", origin, ".");
	writeFileSync(join(src, "a.txt"), "one\n");
	git(src, "add", ".");
	git(src, "commit", "-q", "-m", "base");
	git(src, "push", "-q", "-u", "origin", "main");
	writeFileSync(join(src, "b.txt"), "committed, not pushed\n");
	git(src, "add", ".");
	git(src, "commit", "-q", "-m", "unpushed");
	writeFileSync(join(src, "a.txt"), "one\ntwo\n");
	writeFileSync(join(src, "new.txt"), "untracked\n");
	writeFileSync(join(src, "bin.dat"), Buffer.from([0, 1, 2, 255, 0, 7]));
	writeFileSync(join(src, ".env"), "TOKEN=secret\n");
	const indexBefore = readFileSync(join(src, ".git", "index"));

	const w = await workPatch(src);
	expect(w).not.toBeNull();
	expect(w!.commits).toBe(1);
	expect(w!.upstream).toBe("origin/main");
	expect(w!.excluded).toEqual([".env"]);
	expect(w!.files).toBe(3);
	expect(w!.uncommittedPatch + w!.commitsPatch).not.toContain("TOKEN=secret");
	// The agent's own index is untouched and nothing was staged.
	expect(readFileSync(join(src, ".git", "index"))).toEqual(indexBefore);
	expect(git(src, "status", "--porcelain")).toContain("?? new.txt");

	// Applies in a clean clone at the merge base.
	const dst = tmp();
	git(dst, "clone", "-q", origin, ".");
	const patches = tmp();
	writeFileSync(join(patches, "commits.patch"), w!.commitsPatch);
	writeFileSync(join(patches, "uncommitted.patch"), w!.uncommittedPatch);
	git(dst, "checkout", "-q", w!.base!);
	git(dst, "am", "-q", join(patches, "commits.patch"));
	expect(git(dst, "status", "--porcelain")).toBe("");
	git(dst, "apply", "--index", join(patches, "uncommitted.patch"));
	expect(git(dst, "log", "--format=%s", "-1").trim()).toBe("unpushed");
	expect(readFileSync(join(dst, "b.txt"), "utf8")).toBe(
		"committed, not pushed\n",
	);
	expect(readFileSync(join(dst, "a.txt"), "utf8")).toBe("one\ntwo\n");
	expect(readFileSync(join(dst, "new.txt"), "utf8")).toBe("untracked\n");
	expect([...readFileSync(join(dst, "bin.dat"))]).toEqual([0, 1, 2, 255, 0, 7]);
	expect(existsSync(join(dst, ".env"))).toBe(false);
});

test("no upstream: only the uncommitted work, on HEAD", async () => {
	const src = tmp();
	git(src, "init", "-q", "-b", "main");
	writeFileSync(join(src, "a.txt"), "one\n");
	git(src, "add", ".");
	git(src, "commit", "-q", "-m", "base");
	writeFileSync(join(src, "a.txt"), "changed\n");
	const w = await workPatch(src);
	expect(w!.upstream).toBeNull();
	expect(w!.commits).toBe(0);
	expect(w!.files).toBe(1);
	expect(w!.commitsPatch).toBe("");
	expect(w!.uncommittedPatch).toContain("+changed");
});

test("not a git worktree: null", async () => {
	expect(await workPatch(tmp())).toBeNull();
});

test("a committed secret stays out of commits.patch, and a changed tracked secret is not deleted", async () => {
	const origin = tmp();
	git(origin, "init", "-q", "--bare", "-b", "main");
	const src = tmp();
	git(src, "clone", "-q", origin, ".");
	writeFileSync(join(src, "a.txt"), "one\n");
	writeFileSync(join(src, ".npmrc"), "//registry/:_authToken=old\n");
	git(src, "add", ".");
	git(src, "commit", "-q", "-m", "base");
	git(src, "push", "-q", "-u", "origin", "main");
	writeFileSync(join(src, "id_rsa"), "PRIVATE KEY BODY\n");
	writeFileSync(join(src, "c.txt"), "code\n");
	git(src, "add", ".");
	git(src, "commit", "-q", "-m", "key and code");
	writeFileSync(join(src, ".npmrc"), "//registry/:_authToken=new\n");
	writeFileSync(join(src, "a.txt"), "one\ntwo\n");

	const w = await workPatch(src);
	expect(w!.excluded).toEqual([".npmrc", "id_rsa"]);
	expect(w!.commitsPatch).toContain("c.txt");
	expect(w!.commitsPatch).not.toContain("PRIVATE KEY BODY");
	expect(w!.uncommittedPatch).not.toContain(".npmrc");
	expect(w!.uncommittedPatch).not.toContain("_authToken");
	expect(w!.files).toBe(1);

	// The receiver keeps its own .npmrc: the patch does not delete it.
	const dst = tmp();
	git(dst, "clone", "-q", origin, ".");
	const patches = tmp();
	writeFileSync(join(patches, "commits.patch"), w!.commitsPatch);
	writeFileSync(join(patches, "uncommitted.patch"), w!.uncommittedPatch);
	git(dst, "am", "-q", join(patches, "commits.patch"));
	git(dst, "apply", "--index", join(patches, "uncommitted.patch"));
	expect(readFileSync(join(dst, ".npmrc"), "utf8")).toContain("=old");
	expect(existsSync(join(dst, "id_rsa"))).toBe(false);
	expect(readFileSync(join(dst, "c.txt"), "utf8")).toBe("code\n");
	expect(readFileSync(join(dst, "a.txt"), "utf8")).toBe("one\ntwo\n");
});

test("a git failure is reported as a failure, not as no repository", async () => {
	const src = tmp();
	git(src, "init", "-q", "-b", "main");
	writeFileSync(join(src, "a.txt"), "one\n");
	git(src, "add", ".");
	git(src, "commit", "-q", "-m", "base");
	// A corrupt HEAD tree makes read-tree fail.
	const tree = git(src, "rev-parse", "HEAD^{tree}").trim();
	rmSync(join(src, ".git", "objects", tree.slice(0, 2), tree.slice(2)));
	const w = await workPatch(src);
	expect(w).not.toBeNull();
	expect(w!.failed).toBeTruthy();
	expect(w!.uncommittedPatch).toBe("");
});

test("reports commits ahead of default branch even when upstream has 0 unpushed commits", async () => {
	const origin = tmp();
	git(origin, "init", "-q", "--bare", "-b", "main");
	const src = tmp();
	git(src, "clone", "-q", origin, ".");
	writeFileSync(join(src, "base.txt"), "base\n");
	git(src, "add", ".");
	git(src, "commit", "-q", "-m", "initial");
	git(src, "push", "-q", "-u", "origin", "main");
	git(src, "checkout", "-q", "-b", "feature");
	writeFileSync(join(src, "feat.txt"), "feat\n");
	git(src, "add", ".");
	git(src, "commit", "-q", "-m", "feature commit");
	git(src, "push", "-q", "-u", "origin", "feature");

	const w = await workPatch(src);
	expect(w).not.toBeNull();
	expect(w!.commits).toBe(0);
	expect(w!.defaultBranch).toBe("origin/main");
	expect(w!.commitsAheadOfDefault).toBe(1);
	expect(w!.defaultCommitSubjects?.[0]).toContain("feature commit");
});
