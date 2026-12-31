import { readFile, realpath, stat } from "node:fs/promises";
import { dirname, join } from "node:path";
import { installRoot, retainedBuilds } from "../paths.ts";

/** Reads the build id of the web app in `root`, again only after a change. */
export function webBuildReader(root: string) {
	let built: { mtime: number; build: string | undefined } | null = null;
	const file = join(root, "index.html");
	return async (): Promise<string | undefined> => {
		try {
			const mtime = (await stat(file)).mtimeMs;
			if (built?.mtime !== mtime) {
				const html = await readFile(file, "utf8");
				const build = /<meta name="pulsar-build" content="([0-9a-f]+)">/.exec(
					html,
				)?.[1];
				built = { mtime, build };
			}
			return built.build;
		} catch {
			return undefined;
		}
	};
}

/** Lists the web roots of the other retained builds, kept for 30 seconds. */
export function olderWebRootsReader(root: string) {
	let older: { at: number; roots: Promise<string[]> } | null = null;
	return (): Promise<string[]> => {
		const now = Date.now();
		if (older && now - older.at < 30_000) return older.roots;
		const roots = (async () => {
			try {
				const own = await realpath(root);
				const install = await realpath(installRoot());
				const version = dirname(dirname(own));
				if (dirname(version) !== install) return [];
				const self = version.slice(install.length + 1);
				return (await retainedBuilds(install))
					.filter((v) => v !== self)
					.map((v) => join(install, v, "dist", "web"));
			} catch {
				return [];
			}
		})();
		older = { at: now, roots };
		return roots;
	};
}
