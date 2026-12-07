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
	utimesSync,
} from "node:fs";
import { basename, join } from "node:path";
import { buildRetention } from "../paths.ts";
import { dirFingerprint } from "./fingerprint.ts";

export { dirFingerprint };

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
		const target = readlinkSync(join(root, "current"));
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
				renameSync(copy, target);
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
			previous = readlinkSync(current);
		} catch (err) {
			if ((err as NodeJS.ErrnoException).code !== "ENOENT") throw err;
		}
		const link = join(stage, "current");
		symlinkSync(build, link);
		renameSync(link, current);
		const { prune } = await buildRetention(root);
		const inUse = new Set([build, previous, basename(source)]);
		for (const name of prune) {
			if (!inUse.has(name) && name !== readlinkSync(current))
				rmSync(join(root, name), { recursive: true, force: true });
		}
		return { current, changed: previous !== build };
	} finally {
		rmSync(stage, { recursive: true, force: true });
	}
}
