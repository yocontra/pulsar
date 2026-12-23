import { lstat, readdir, rm } from "node:fs/promises";
import { join } from "node:path";
import { inspectRoot, stateDir } from "../paths.ts";
import { failUsage } from "./shared.ts";

export async function storage(args: string[]) {
	const apply =
		args.length === 2 && args[0] === "clean" && args[1] === "--apply";
	if (args.length && !apply && !(args.length === 1 && args[0] === "clean"))
		failUsage("storage");
	const root = stateDir();
	const cutoff = Date.now() - 7 * 86400000;
	async function scan(
		dir: string,
		depth: number,
		clean: boolean,
	): Promise<number> {
		let bytes = 0;
		for (const entry of await readdir(dir, { withFileTypes: true })) {
			const path = join(dir, entry.name);
			if (entry.isDirectory()) {
				if (clean && depth === 1 && (await lstat(path)).mtimeMs < cutoff) {
					console.log(apply ? "Removing" : "Would remove", path);
					if (apply) {
						await rm(path, { force: true, recursive: true });
						continue;
					}
				}
				bytes += await scan(path, depth + 1, clean);
			} else if (entry.isFile()) bytes += (await lstat(path)).size;
		}
		return bytes;
	}
	const snapshots = inspectRoot();
	if ((await lstat(snapshots).catch(() => null))?.isDirectory())
		console.log("inspect", await scan(snapshots, 0, !!args.length), "bytes");
	for (const entry of await readdir(root, { withFileTypes: true }).catch(
		() => [],
	)) {
		const path = join(root, entry.name);
		if (entry.isDirectory())
			console.log(entry.name, await scan(path, 0, false), "bytes");
		else if (entry.isFile())
			console.log(entry.name, (await lstat(path)).size, "bytes");
	}
}
