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
import { delimiter, join } from "node:path";
import { workPatch } from "../src/service/work-patch.ts";
import { withEnv } from "./helpers.ts";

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
		{
			cwd,
			encoding: "utf8",
		},
	);

test("workPatch bundles unpushed commits, edits, untracked/binary files, and excludes secrets", async () => {
	const origin = tmp();
	git(origin, "init", "-q", "--bare", "-b", "main");
	const src = tmp();
	git(src, "clone", "-q", origin, ".");
	writeFileSync(join(src, "a.txt"), "one\n");
	writeFileSync(join(src, ".npmrc"), "//reg/:_authToken=old\n");
	git(src, "add", ".");
	git(src, "commit", "-q", "-m", "base");
	git(src, "push", "-q", "-u", "origin", "main");

	writeFileSync(join(src, "b.txt"), "committed, not pushed\n");
	writeFileSync(join(src, "id_rsa"), "PRIVATE KEY BODY\n");
	git(src, "add", ".");
	git(src, "commit", "-q", "-m", "unpushed");

	writeFileSync(join(src, "a.txt"), "one\ntwo\n");
	writeFileSync(join(src, "new.txt"), "untracked\n");
	writeFileSync(join(src, "bin.dat"), Buffer.from([0, 1, 2, 255, 0, 7]));
	writeFileSync(join(src, ".env"), "TOKEN=secret\n");
	writeFileSync(join(src, ".npmrc"), "//reg/:_authToken=new\n");
	const indexBefore = readFileSync(join(src, ".git", "index"));

	const w = await workPatch(src);
	expect(w).toMatchObject({
		commits: 1,
		upstream: "origin/main",
		excluded: [".env", ".npmrc", "id_rsa"],
		files: 3,
	});
	expect(w!.uncommittedPatch + w!.commitsPatch).not.toMatch(
		/TOKEN=secret|PRIVATE KEY BODY|_authToken/,
	);
	expect(readFileSync(join(src, ".git", "index"))).toEqual(indexBefore);
	expect(git(src, "status", "--porcelain")).toContain("?? new.txt");

	const dst = tmp();
	git(dst, "clone", "-q", origin, ".");
	const patches = tmp();
	writeFileSync(join(patches, "c.patch"), w!.commitsPatch);
	writeFileSync(join(patches, "u.patch"), w!.uncommittedPatch);
	git(dst, "checkout", "-q", w!.base!);
	git(dst, "am", "-q", join(patches, "c.patch"));
	git(dst, "apply", "--index", join(patches, "u.patch"));
	expect(git(dst, "log", "--format=%s", "-1").trim()).toBe("unpushed");
	expect(readFileSync(join(dst, "b.txt"), "utf8")).toBe(
		"committed, not pushed\n",
	);
	expect(readFileSync(join(dst, "a.txt"), "utf8")).toBe("one\ntwo\n");
	expect(readFileSync(join(dst, "new.txt"), "utf8")).toBe("untracked\n");
	expect(readFileSync(join(dst, ".npmrc"), "utf8")).toContain("=old");
	expect([...readFileSync(join(dst, "bin.dat"))]).toEqual([0, 1, 2, 255, 0, 7]);
	expect(existsSync(join(dst, ".env"))).toBe(false);
	expect(existsSync(join(dst, "id_rsa"))).toBe(false);
});

test("workPatch handles no upstream, non-git, broken git object, and default-branch divergence", async () => {
	expect(await workPatch(tmp())).toBeNull();

	const origin = tmp();
	git(origin, "init", "-q", "--bare", "-b", "main");
	const src = tmp();
	git(src, "clone", "-q", origin, ".");
	writeFileSync(join(src, "a.txt"), "one\n");
	git(src, "add", ".");
	git(src, "commit", "-q", "-m", "base");
	git(src, "push", "-q", "-u", "origin", "main");
	git(src, "checkout", "-q", "-b", "feature");
	writeFileSync(join(src, "feat.txt"), "feat\n");
	git(src, "add", ".");
	git(src, "commit", "-q", "-m", "feature commit");
	git(src, "push", "-q", "-u", "origin", "feature");
	const feat = await workPatch(src);
	expect(feat).toMatchObject({
		commits: 0,
		defaultBranch: "origin/main",
		commitsAheadOfDefault: 1,
	});
	expect(feat!.defaultCommitSubjects?.[0]).toContain("feature commit");

	const local = tmp();
	git(local, "init", "-q", "-b", "main");
	writeFileSync(join(local, "a.txt"), "one\n");
	git(local, "add", ".");
	git(local, "commit", "-q", "-m", "base");
	writeFileSync(join(local, "a.txt"), "changed\n");
	const noUp = await workPatch(local);
	expect(noUp).toMatchObject({
		upstream: null,
		commits: 0,
		files: 1,
		commitsPatch: "",
	});
	expect(noUp!.uncommittedPatch).toContain("+changed");

	const tree = git(local, "rev-parse", "HEAD^{tree}").trim();
	rmSync(join(local, ".git", "objects", tree.slice(0, 2), tree.slice(2)));
	const broken = await workPatch(local);
	expect(broken?.failed).toEqual(expect.stringMatching(/\S/));
	expect(broken?.uncommittedPatch).toBe("");
});

test("workPatch excludes a secret that unpushed commits add and then remove", async () => {
	const origin = tmp();
	git(origin, "init", "-q", "--bare", "-b", "main");
	const src = tmp();
	git(src, "clone", "-q", origin, ".");
	writeFileSync(join(src, "a.txt"), "one\n");
	git(src, "add", ".");
	git(src, "commit", "-q", "-m", "base");
	git(src, "push", "-q", "-u", "origin", "main");

	writeFileSync(join(src, ".env"), "TOKEN=secret\n");
	writeFileSync(join(src, "b.txt"), "kept\n");
	git(src, "add", ".");
	git(src, "commit", "-q", "-m", "add env");
	git(src, "rm", "-q", ".env");
	git(src, "commit", "-q", "-m", "remove env");

	const w = await workPatch(src);
	expect(w).toMatchObject({ commits: 2, excluded: [".env"] });
	expect(w!.commitsPatch).toContain("kept");
	expect(w!.commitsPatch).not.toContain("TOKEN=secret");
});

test("workPatch leaves out the old content of a secret file that was renamed", async () => {
	const src = tmp();
	git(src, "init", "-q", "-b", "main");
	const rest = Array.from({ length: 20 }, (_, i) => `NAME_${i}=v${i}\n`).join(
		"",
	);
	writeFileSync(join(src, ".env"), `API_KEY=oldsecret\n${rest}`);
	git(src, "add", ".");
	git(src, "commit", "-q", "-m", "base");
	rmSync(join(src, ".env"));
	writeFileSync(join(src, "settings.txt"), `API_KEY=rotated\n${rest}`);

	const w = await workPatch(src);
	expect(w?.excluded).toEqual([".env"]);
	expect(w?.uncommittedPatch).not.toMatch(/oldsecret|rename from/);
	expect(w?.uncommittedPatch).toContain("settings.txt");
});

test.skipIf(process.platform === "win32")(
	"workPatch gives no patch when it cannot list the paths to check for secrets",
	async () => {
		const src = tmp();
		git(src, "init", "-q", "-b", "main");
		writeFileSync(join(src, "a.txt"), "one\n");
		git(src, "add", ".");
		git(src, "commit", "-q", "-m", "base");
		writeFileSync(join(src, ".env"), "TOKEN=secret\n");
		const bin = tmp();
		writeFileSync(
			join(bin, "git"),
			`#!/bin/sh
case "$*" in *"diff --cached --name-only"*) exit 1;; esac
exec "${Bun.which("git")}" "$@"
`,
			{ mode: 0o755 },
		);
		await withEnv({ PATH: bin + delimiter + process.env.PATH }, async () => {
			const w = await workPatch(src);
			expect(w?.uncommittedPatch).toBe("");
			expect(w?.failed).toContain("listing the uncommitted paths");
		});
	},
);
