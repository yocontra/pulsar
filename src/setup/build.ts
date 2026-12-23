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
import { dirFingerprint } from "../setup-kit/fingerprint.ts";

export { dirFingerprint };

const WINDOWS = process.platform === "win32";

export function currentBuild(root: string): string {
	return basename(readlinkSync(join(root, "current")).replace(/[\\/]+$/, ""));
}

function pause(ms: number) {
	Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
}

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

function linkCurrent(root: string, stage: string, build: string) {
	const current = join(root, "current");
	if (WINDOWS) {
		try {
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

const present = (source: string) =>
	entries.filter((name) => existsSync(join(source, name)));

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
