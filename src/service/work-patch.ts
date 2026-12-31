import { randomBytes } from "node:crypto";
import { copyFile, stat, unlink, utimes } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { findBase } from "../changes/read.ts";
import { type GitResult, runGit, worktreeRoot } from "../git-write.ts";
import { looksSecret } from "./files.ts";

export const WORK_PATCH_MAX = 20 * 1024 * 1024;
const EMPTY_TREE = "4b825dc642cb6eb9a060e54bf8d69288fbee4904";

export interface WorkPatch {
	commitsPatch: string;
	uncommittedPatch: string;
	root: string;
	head: string | null;
	upstream: string | null;
	base: string | null;
	commits: number;
	defaultBranch?: string | null;
	commitsAheadOfDefault?: number;
	defaultCommitSubjects?: string[];
	files: number;
	excluded: string[];
	tooLarge?: true;
	failed?: string;
}

type Facts = Pick<
	WorkPatch,
	| "root"
	| "head"
	| "upstream"
	| "base"
	| "commits"
	| "defaultBranch"
	| "commitsAheadOfDefault"
	| "defaultCommitSubjects"
>;

const failed = (facts: Facts, step: string): WorkPatch => ({
	...facts,
	commitsPatch: "",
	uncommittedPatch: "",
	files: 0,
	excluded: [],
	failed: step,
});

const out = (r: GitResult) => (r.ok ? r.stdout.trim() : null);

export async function workPatch(cwd: string): Promise<WorkPatch | null> {
	const root = await worktreeRoot(cwd);
	if (!root) return null;
	const read = { mode: "read" as const, root, timeoutMs: 30_000 };
	const big = { ...read, maxBuffer: WORK_PATCH_MAX + 1024 * 1024 };
	const head = out(
		await runGit(root, ["rev-parse", "--verify", "-q", "HEAD"], read),
	);
	const [upstream, def] = head
		? await Promise.all([
				runGit(
					root,
					["rev-parse", "--abbrev-ref", "--symbolic-full-name", "@{upstream}"],
					read,
				).then(out),
				findBase(root, "user").catch(() => null),
			])
		: [null, null];
	const base =
		head && upstream
			? out(await runGit(root, ["merge-base", "HEAD", "@{upstream}"], read))
			: null;
	let defaultBranch: string | null = def?.ref ?? null;
	let commitsAheadOfDefault = 0;
	let defaultCommitSubjects: string[] = [];
	if (head && def && def.sha !== head) {
		const defBase = out(
			await runGit(root, ["merge-base", "HEAD", def.sha], read),
		);
		if (defBase && defBase !== head) {
			commitsAheadOfDefault = Number(
				out(
					await runGit(root, ["rev-list", "--count", `${defBase}..HEAD`], read),
				) ?? 0,
			);
			if (commitsAheadOfDefault > 0) {
				const log = out(
					await runGit(
						root,
						["log", "--oneline", "-n", "10", `${defBase}..HEAD`],
						read,
					),
				);
				if (log) defaultCommitSubjects = log.split("\n").filter(Boolean);
			}
		}
	} else {
		defaultBranch = def?.ref ?? null;
	}
	let commits = 0;
	let committed = "";
	const excluded = new Set<string>();
	const baseFacts = {
		root,
		head,
		upstream,
		base,
		defaultBranch,
		commitsAheadOfDefault,
		defaultCommitSubjects,
	};
	if (base && base !== head) {
		commits = Number(
			out(await runGit(root, ["rev-list", "--count", `${base}..HEAD`], read)) ??
				0,
		);
		const facts = { ...baseFacts, commits };
		const touched = await runGit(
			root,
			[
				"log",
				"--format=",
				"--name-only",
				"-z",
				"--no-renames",
				`${base}..HEAD`,
			],
			read,
		);
		if (!touched.ok) return failed(facts, "listing the committed paths");
		for (const path of touched.stdout.split("\0").filter(Boolean))
			if (looksSecret(path)) excluded.add(path);
		const r = await runGit(
			root,
			[
				"format-patch",
				"--stdout",
				"--binary",
				"--no-signature",
				`${base}..HEAD`,
				"--",
				".",
				...[...excluded].map((path) => `:(exclude,literal)${path}`),
			],
			{ ...big, env: { GIT_LITERAL_PATHSPECS: "0" } },
		);
		if (!r.ok) return tooLargeOr(r, facts, "git format-patch");
		committed = r.stdout;
	}
	const facts = { ...baseFacts, commits };
	const index = join(
		tmpdir(),
		`pulsar-inspect-${randomBytes(8).toString("hex")}.index`,
	);
	const env = { GIT_INDEX_FILE: index };
	try {
		const own = out(
			await runGit(
				root,
				["rev-parse", "--path-format=absolute", "--git-path", "index"],
				read,
			),
		);
		const copied = !!head && !!own && (await copyIndex(own, index));
		if (!copied) {
			const seed = await runGit(
				root,
				["read-tree", head ? "HEAD" : "--empty"],
				{ ...read, env },
			);
			if (!seed.ok) return failed(facts, "git read-tree");
		}
		const add = await runGit(root, ["add", "-A", "--", "."], {
			...read,
			env,
			timeoutMs: 60_000,
		});
		if (!add.ok)
			return failed(facts, "git add (a large untracked folder can time out)");
		const names = await runGit(
			root,
			[
				"diff",
				"--cached",
				"--name-only",
				"-z",
				"--no-renames",
				head ?? EMPTY_TREE,
			],
			{ ...read, env },
		);
		if (!names.ok) return failed(facts, "listing the uncommitted paths");
		const paths = names.stdout.split("\0").filter(Boolean);
		const secret = paths.filter(looksSecret);
		if (secret.length) {
			const reset = await runGit(
				root,
				head
					? ["reset", "-q", "HEAD", "--", ...secret]
					: ["rm", "--cached", "-q", "--ignore-unmatch", "--", ...secret],
				{ ...read, env },
			);
			if (!reset.ok) return failed(facts, "leaving out secret-looking paths");
			for (const path of secret) excluded.add(path);
		}
		const diff = await runGit(
			root,
			["diff", "--cached", "--binary", head ?? EMPTY_TREE],
			{ ...big, env },
		);
		if (!diff.ok) return tooLargeOr(diff, facts, "git diff");
		const result = {
			...facts,
			files: paths.length - secret.length,
			excluded: [...excluded].sort(),
		};
		return committed.length + diff.stdout.length > WORK_PATCH_MAX
			? { ...result, commitsPatch: "", uncommittedPatch: "", tooLarge: true }
			: { ...result, commitsPatch: committed, uncommittedPatch: diff.stdout };
	} finally {
		await unlink(index).catch(() => {});
		await unlink(`${index}.lock`).catch(() => {});
	}
}

function tooLargeOr(r: GitResult, facts: Facts, step: string): WorkPatch {
	if (!r.ok && r.code === "overflow")
		return {
			...facts,
			commitsPatch: "",
			uncommittedPatch: "",
			files: 0,
			excluded: [],
			tooLarge: true,
		};
	return failed(facts, step);
}

async function copyIndex(from: string, to: string): Promise<boolean> {
	try {
		const st = await stat(from);
		await copyFile(from, to);
		await utimes(to, st.atime, st.mtime);
		return true;
	} catch {
		return false;
	}
}
