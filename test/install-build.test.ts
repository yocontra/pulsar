import { expect, test } from "bun:test";
import {
	existsSync,
	mkdirSync,
	readdirSync,
	readFileSync,
	readlinkSync,
	rmSync,
	statSync,
	symlinkSync,
	utimesSync,
	writeFileSync,
} from "node:fs";
import { createServer } from "node:net";
import { dirname, join } from "node:path";
import { ensureDir, KEEP_BUILDS } from "../src/paths.ts";
import {
	buildIsCurrent,
	currentBuild,
	installBuild,
} from "../src/setup/build.ts";
import { withTempDir } from "./helpers.ts";

test("installBuild atomicity, symlink/retention preservation, ensureDir permissions, and buildIsCurrent", () =>
	withTempDir("p-build-", async (tmp) => {
		const source = join(tmp, "pkg");
		const dist = join(source, "dist");
		const root = join(tmp, "install");
		const current = join(root, "current");
		const server = createServer();
		try {
			mkdirSync(dist, { recursive: true });
			writeFileSync(join(dist, "cli.js"), "first build");
			await installBuild(source, root, "1.0.0");
			const first = currentBuild(root);
			await installBuild(source, root, "1.0.0");
			expect(currentBuild(root)).toBe(first);
			writeFileSync(join(dist, "cli.js"), "second build");
			await new Promise<void>((done) =>
				server.listen(join(dist, "socket"), done),
			);
			await expect(installBuild(source, root, "1.0.0")).rejects.toThrow();
			expect([
				readFileSync(join(current, "dist", "cli.js"), "utf8"),
				readdirSync(root).sort(),
			]).toEqual(["first build", [first, "current"]]);
			await new Promise<void>((done) => server.close(() => done()));
			await Promise.all([
				installBuild(source, root, "1.0.0"),
				installBuild(source, root, "1.0.0"),
			]);
			expect([
				readFileSync(join(current, "dist", "cli.js"), "utf8"),
				readFileSync(join(root, first, "dist", "cli.js"), "utf8"),
				readdirSync(root).length,
			]).toEqual(["second build", "first build", 3]);
			const damaged = currentBuild(root);
			rmSync(join(current, "dist", "cli.js"));
			await installBuild(source, root, "1.0.0");
			expect([
				currentBuild(root) !== damaged,
				readFileSync(join(current, "dist", "cli.js"), "utf8"),
			]).toEqual([true, "second build"]);
		} finally {
			if (server.listening)
				await new Promise<void>((done) => server.close(() => done()));
		}

		const stateDir = join(tmp, "state");
		await Promise.all([ensureDir(stateDir), ensureDir(stateDir)]);
		if (process.platform !== "win32")
			expect(statSync(stateDir).mode & 0o777).toBe(0o700);

		const builds = join(tmp, "builds");
		mkdirSync(builds);
		writeFileSync(join(builds, "2.0.0"), "release notes");
		symlinkSync(source, join(builds, "1.0.0-local"));
		const old = join(builds, "1.0.0");
		mkdirSync(join(old, "dist"), { recursive: true });
		writeFileSync(join(old, "dist", "cli.js"), "previous build");
		utimesSync(old, 1, 1);
		const linkedCli = join(builds, "3.1.0", "dist", "cli.js");
		mkdirSync(dirname(linkedCli), { recursive: true });
		symlinkSync(join(dist, "cli.js"), linkedCli);
		for (let i = 0; i < KEEP_BUILDS; i++) {
			mkdirSync(join(builds, `4.0.${i}`, "dist"), { recursive: true });
			writeFileSync(join(builds, `4.0.${i}`, "dist", "cli.js"), "recent build");
		}
		utimesSync(join(builds, "3.1.0"), 1, 1);
		await installBuild(source, builds, "1.1.0");
		expect([
			existsSync(old),
			readlinkSync(linkedCli),
			readFileSync(join(builds, "2.0.0"), "utf8"),
			readlinkSync(join(builds, "1.0.0-local")),
		]).toEqual([false, join(dist, "cli.js"), "release notes", source]);

		const curSrc = join(tmp, "cur-src");
		const curRoot = join(tmp, "cur-root");
		mkdirSync(join(curSrc, "dist"), { recursive: true });
		writeFileSync(join(curSrc, "dist", "cli.js"), "one");
		expect(buildIsCurrent(curSrc, curRoot, "1.0.0")).toBe(false);
		expect((await installBuild(curSrc, curRoot, "1.0.0")).changed).toBe(true);
		expect([
			buildIsCurrent(curSrc, curRoot, "1.0.0"),
			buildIsCurrent(curSrc, curRoot, "1.1.0"),
		]).toEqual([true, false]);
		writeFileSync(
			join(curRoot, currentBuild(curRoot), "dist", "cli.js"),
			"damaged",
		);
		expect(buildIsCurrent(curSrc, curRoot, "1.0.0")).toBe(false);
		expect((await installBuild(curSrc, curRoot, "1.0.0")).changed).toBe(true);
		writeFileSync(join(curSrc, "dist", "cli.js"), "two");
		expect(buildIsCurrent(curSrc, curRoot, "1.0.0")).toBe(false);
	}));
