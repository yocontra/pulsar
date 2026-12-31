import { expect, test } from "bun:test";
import { mkdtemp, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { loadPluginModule } from "../src/plugins/loader.ts";

test("a reload runs the plugin file as it is now, also through a link", async () => {
	const dir = await mkdtemp(join(tmpdir(), "pulsar-reload-"));
	try {
		const file = join(dir, "plugin.mjs");
		const link = join(dir, "link.mjs");
		await writeFile(file, "");
		const paths = [file];
		// A file link needs extra rights on Windows.
		if (process.platform !== "win32") {
			await symlink(file, link);
			paths.push(link);
		}
		for (const path of paths)
			for (const version of ["1.0.0", "2.0.0", "3.0.0"]) {
				await writeFile(
					file,
					`export default { id: "fresh", version: "${version}", activate() {} };`,
				);
				const { plugin } = await loadPluginModule(
					{
						id: "fresh" as never,
						source: { kind: "local", path },
						enabled: true,
						config: {},
					},
					{ bustCache: true },
				);
				expect(plugin.version).toBe(version);
			}
	} finally {
		await rm(dir, { recursive: true, force: true });
	}
});
