import {
	cpSync,
	existsSync,
	lstatSync,
	mkdirSync,
	mkdtempSync,
	readlinkSync,
	renameSync,
	rmSync,
	symlinkSync,
	unlinkSync,
	utimesSync,
} from "node:fs";
import { basename, join } from "node:path";
import { buildRetention } from "../paths.ts";
import { dirFingerprint } from "./fingerprint.ts";

export { dirFingerprint };

const WINDOWS = process.platform === "win32";

/**
 * The build `<root>/current` points at, by name. A junction (Windows)
 * reads back as an absolute path, a symlink as the name.
 */
export function currentBuild(root: string): string {
	return basename(readlinkSync(join(root, "current")).replace(/[\\/]+$/, ""));
}

/** Blocks for `ms` (a short retry in synchronous code). */
function pause(ms: number) {
	Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
}

/**
 * `renameSync`, retried while Windows briefly holds a file in a new folder
 * (a virus scanner, the search indexer). Renaming onto an existing folder
 * fails there with EPERM rather than ENOTEMPTY: reported as EEXIST.
 */
function renameDir(from: string, to: string) {
	for (let attempt = 0; ; attempt++) {
		try {
			renameSync(from, to);
			return;
		} catch (err) {
			const e = err as NodeJS.ErrnoException;
			if (!WINDOWS || !["EPERM", "EBUSY", "EACCES"].includes(e.code ?? ""))
				throw err;
			if (existsSync(to)) {
				e.code = "EEXIST";
				throw e;
			}
			if (attempt >= 30) throw err;
			pause(100);
		}
	}
}

/**
 * Points `<root>/current` at `build`: a symlink swapped in by rename, so it
 * never goes missing. On Windows a directory junction (no admin rights
 * needed), replaced in place.
 */
function linkCurrent(root: string, stage: string, build: string) {
	const current = join(root, "current");
	if (WINDOWS) {
		try {
			// A junction is removed like a file; never recurse into the build.
			unlinkSync(current);
		} catch (err) {
			if ((err as NodeJS.ErrnoException).code !== "ENOENT") throw err;
		}
		symlinkSync(join(root, build), current, "junction");
		return;
	}
	const link = join(stage, "current");
	symlinkSync(build, link);
	renameSync(link, current);
}

const entries = ["package.json", "dist", "skills", "README.md", "LICENSE"];

/** The build entries `source` has, i.e. what `installBuild` copies. */
const present = (source: string) =>
	entries.filter((name) => existsSync(join(source, name)));

/**
 * Read-only: true when `<root>/current` already is an intact copy of this
 * build of `source`, so `installBuild` would change nothing.
 */
export function buildIsCurrent(source: string, root: string, version: string) {
	try {
		const target = currentBuild(root);
		const digest = dirFingerprint(source, present(source));
		const base = `${version}-${digest}`;
		if (target !== base && !target.startsWith(`${base}-`)) return false;
		return dirFingerprint(join(root, target)) === digest;
	} catch {
		return false;
	}
}

/**
 * Publish a complete immutable build before switching the stable CLI link.
 * `changed`: `current` now points at a different build than before.
 */
export async function installBuild(
	source: string,
	root: string,
	version: string,
): Promise<{ current: string; changed: boolean }> {
	if (!existsSync(join(source, "dist", "cli.js")))
		throw new Error(
			`no build found at ${join(source, "dist", "cli.js")}. Run \`bun run build\` first.`,
		);
	mkdirSync(root, { recursive: true });
	const stage = mkdtempSync(join(root, ".setup-"));
	const current = join(root, "current");
	try {
		const copy = join(stage, "package");
		mkdirSync(copy);
		for (const name of present(source))
			cpSync(join(source, name), join(copy, name), {
				recursive: true,
				verbatimSymlinks: true,
			});
		const digest = dirFingerprint(copy);
		const base = `${version}-${digest}`;
		let build = base;
		for (let attempt = 1; ; attempt++) {
			const target = join(root, build);
			try {
				renameDir(copy, target);
				break;
			} catch (err) {
				if (
					!["ENOTEMPTY", "EEXIST", "ENOTDIR"].includes(
						(err as NodeJS.ErrnoException).code ?? "",
					)
				)
					throw err;
			}
			if (
				lstatSync(target).isDirectory() &&
				dirFingerprint(target) === digest
			) {
				const now = new Date();
				utimesSync(target, now, now);
				break;
			}
			// Repair a damaged install without writing into a running process's build.
			build = `${base}-${attempt}`;
		}
		let previous: string | undefined;
		try {
			previous = currentBuild(root);
		} catch (err) {
			if ((err as NodeJS.ErrnoException).code !== "ENOENT") throw err;
		}
		linkCurrent(root, stage, build);
		const { prune } = await buildRetention(root);
		const inUse = new Set([build, previous, basename(source)]);
		for (const name of prune) {
			if (!inUse.has(name) && name !== currentBuild(root))
				rmSync(join(root, name), { recursive: true, force: true });
		}
		return { current, changed: previous !== build };
	} finally {
		rmSync(stage, { recursive: true, force: true });
	}
}
