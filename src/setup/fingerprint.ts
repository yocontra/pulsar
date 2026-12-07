import { createHash } from "node:crypto";
import { lstatSync, readdirSync, readFileSync, readlinkSync } from "node:fs";
import { join } from "node:path";

/**
 * A hash of a folder's tree: names, executable bits, file and link contents.
 * `names` limits it to those top-level entries (the ones a build copies).
 */
export function dirFingerprint(dir: string, names?: readonly string[]) {
	const hash = createHash("sha256");
	function visit(rel: string) {
		const path = join(dir, rel);
		const stat = lstatSync(path);
		hash.update(JSON.stringify([rel, stat.mode & 0o111])).update("\0");
		if (stat.isDirectory()) {
			hash.update("d");
			for (const name of readdirSync(path).sort()) visit(join(rel, name));
		} else {
			const link = stat.isSymbolicLink();
			const content = link ? readlinkSync(path) : readFileSync(path);
			hash
				.update(link ? "l" : "f")
				.update(createHash("sha256").update(content).digest());
		}
	}
	for (const name of [...(names ?? readdirSync(dir))].sort()) visit(name);
	return hash.digest("hex").slice(0, 24);
}
