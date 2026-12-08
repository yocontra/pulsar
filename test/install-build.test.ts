import { expect, test } from "bun:test";
import {
	existsSync,
	mkdirSync,
	mkdtempSync,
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
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { ensureDir, KEEP_BUILDS } from "../src/paths.ts";
import {
	buildIsCurrent,
	currentBuild,
	installBuild,
} from "../src/setup/build.ts";

test("same-version setup keeps running code intact and only switches complete builds", async () => {
	const tmp = mkdtempSync(join(tmpdir(), "p-build-"));
	const source = join(tmp, "pkg");
	const dist = join(source, "dist");
	const root = join(tmp, "install");
	const current = join(root, "current");
	const server = createServer();
	try {
		mkdirSync(dist, { recursive: true });
		const cli = join(dist, "cli.js");
		writeFileSync(cli, "first build");
		await installBuild(source, root, "1.0.0");
		const first = currentBuild(root);
		await installBuild(source, root, "1.0.0");
		expect(currentBuild(root)).toBe(first);
		writeFileSync(cli, "second build");
		// A socket cannot be copied. Even after cli.js was staged, the active
		// tree must remain complete and the staging directory must be removed.
		await new Promise<void>((done) =>
			server.listen(join(dist, "socket"), done),
		);
		await expect(installBuild(source, root, "1.0.0")).rejects.toThrow();
		expect(readFileSync(join(current, "dist", "cli.js"), "utf8")).toBe(
			"first build",
		);
		expect(readdirSync(root).sort()).toEqual([first, "current"]);
		await new Promise<void>((done) => server.close(() => done()));
		await Promise.all([
			installBuild(source, root, "1.0.0"),
			installBuild(source, root, "1.0.0"),
		]);
		expect(readFileSync(join(current, "dist", "cli.js"), "utf8")).toBe(
			"second build",
		);
		expect(readFileSync(join(root, first, "dist", "cli.js"), "utf8")).toBe(
			"first build",
		);
		expect(readdirSync(root)).toHaveLength(3);
		const damaged = currentBuild(root);
		rmSync(join(current, "dist", "cli.js"));
		await installBuild(source, root, "1.0.0");
		expect(currentBuild(root)).not.toBe(damaged);
		expect(readFileSync(join(current, "dist", "cli.js"), "utf8")).toBe(
			"second build",
		);
	} finally {
		if (server.listening)
			await new Promise<void>((done) => server.close(() => done()));
		rmSync(tmp, { recursive: true, force: true });
	}
});

test("a state directory removed between uses is recreated with private permissions", async () => {
	const tmp = mkdtempSync(join(tmpdir(), "p-state-"));
	const dir = join(tmp, "state");
	try {
		await ensureDir(dir);
		rmSync(dir, { recursive: true });
		await Promise.all([ensureDir(dir), ensureDir(dir)]);
		expect(existsSync(dir)).toBe(true);
		// Windows has no POSIX modes.
		if (process.platform !== "win32")
			expect(statSync(dir).mode & 0o777).toBe(0o700);
	} finally {
		rmSync(tmp, { recursive: true, force: true });
	}
});

test("setup preserves files and links next to installed versions", async () => {
	const tmp = mkdtempSync(join(tmpdir(), "p-install-"));
	try {
		const source = join(tmp, "package");
		const root = join(tmp, "builds");
		mkdirSync(join(source, "dist"), { recursive: true });
		writeFileSync(join(source, "dist", "cli.js"), "first build");
		mkdirSync(root);
		writeFileSync(join(root, "2.0.0"), "release notes");
		symlinkSync(source, join(root, "1.0.0-local"));
		const old = join(root, "1.0.0");
		mkdirSync(join(old, "dist"), { recursive: true });
		writeFileSync(join(old, "dist", "cli.js"), "previous build");
		utimesSync(old, 1, 1);
		for (let i = 0; i < KEEP_BUILDS; i++)
			mkdirSync(join(root, `3.0.${i}-notes`));
		const linkedCli = join(root, "3.1.0", "dist", "cli.js");
		mkdirSync(dirname(linkedCli), { recursive: true });
		symlinkSync(join(source, "dist", "cli.js"), linkedCli);
		await installBuild(source, root, "1.1.0");
		expect(readFileSync(join(old, "dist", "cli.js"), "utf8")).toBe(
			"previous build",
		);
		expect(readlinkSync(linkedCli)).toBe(join(source, "dist", "cli.js"));
		expect(existsSync(join(root, "3.0.0-notes"))).toBe(true);
		expect(readFileSync(join(root, "2.0.0"), "utf8")).toBe("release notes");
		expect(readlinkSync(join(root, "1.0.0-local"))).toBe(source);
		// Genuine newer builds displace the old version. Unrelated old folders survive.
		for (let i = 0; i < KEEP_BUILDS; i++) {
			const dist = join(root, `4.0.${i}`, "dist");
			mkdirSync(dist, { recursive: true });
			writeFileSync(join(dist, "cli.js"), "recent build");
		}
		utimesSync(join(root, "3.1.0"), 1, 1);
		await installBuild(source, root, "1.1.0");
		expect(existsSync(old)).toBe(false);
		expect(readlinkSync(linkedCli)).toBe(join(source, "dist", "cli.js"));
	} finally {
		rmSync(tmp, { recursive: true, force: true });
	}
});

test("buildIsCurrent is read-only and matches what installBuild would do", async () => {
	const tmp = mkdtempSync(join(tmpdir(), "p-build-"));
	const source = join(tmp, "pkg");
	const root = join(tmp, "install");
	try {
		mkdirSync(join(source, "dist"), { recursive: true });
		mkdirSync(join(source, "node_modules"), { recursive: true });
		writeFileSync(join(source, "dist", "cli.js"), "one");
		writeFileSync(join(source, "package.json"), "{}");
		expect(buildIsCurrent(source, root, "1.0.0")).toBe(false);
		expect(existsSync(root)).toBe(false);
		expect((await installBuild(source, root, "1.0.0")).changed).toBe(true);
		expect(buildIsCurrent(source, root, "1.0.0")).toBe(true);
		// Files a build doesn't copy don't count.
		writeFileSync(join(source, "node_modules", "x.js"), "x");
		expect(buildIsCurrent(source, root, "1.0.0")).toBe(true);
		expect((await installBuild(source, root, "1.0.0")).changed).toBe(false);
		expect(buildIsCurrent(source, root, "1.1.0")).toBe(false);
		// A damaged copy is not current, and installBuild repairs it.
		const target = join(root, currentBuild(root));
		writeFileSync(join(target, "dist", "cli.js"), "damaged");
		expect(buildIsCurrent(source, root, "1.0.0")).toBe(false);
		expect((await installBuild(source, root, "1.0.0")).changed).toBe(true);
		expect(buildIsCurrent(source, root, "1.0.0")).toBe(true);
		writeFileSync(join(source, "dist", "cli.js"), "two");
		expect(buildIsCurrent(source, root, "1.0.0")).toBe(false);
	} finally {
		rmSync(tmp, { recursive: true, force: true });
	}
});
