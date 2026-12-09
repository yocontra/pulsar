import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import {
	chmodSync,
	mkdtempSync,
	readFileSync,
	rmSync,
	statSync,
	symlinkSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
	copyDetectedEnvFiles,
	detectEnvFiles,
	detectPackageManager,
	detectRepoScripts,
	runRepoScript,
} from "../src/service/workspace-detect.ts";

let root = "";

beforeEach(() => {
	root = mkdtempSync(join(tmpdir(), "pulsar-ws-detect-"));
});

afterEach(() => {
	rmSync(root, { recursive: true, force: true });
});

describe("workspace detection", () => {
	test("detectEnvFiles skips symlinks, oversized files, and production envs; copy sets 0600 and preserves existing", async () => {
		const target = join(root, "secret.txt");
		writeFileSync(target, "TOP_SECRET=1\n");
		writeFileSync(join(root, ".env"), "PORT=3000\n");
		writeFileSync(join(root, ".env.local"), "DEBUG=1\n");
		writeFileSync(join(root, ".env.production"), "PROD_KEY=nope\n");
		writeFileSync(join(root, ".env.prod"), "PROD=1\n");
		if (process.platform !== "win32") {
			symlinkSync(target, join(root, ".env.test"));
		}
		// > 256 KB
		writeFileSync(
			join(root, ".env.development"),
			`BIG=${"x".repeat(260 * 1024)}\n`,
		);

		const detected = await detectEnvFiles(root);
		expect(detected).toEqual([".env", ".env.local"]);

		const wt = mkdtempSync(join(tmpdir(), "pulsar-ws-wt-"));
		try {
			writeFileSync(join(wt, ".env.local"), "EXISTING=keep\n");
			const copied = await copyDetectedEnvFiles(root, wt);
			expect(copied).toEqual([".env"]);
			expect(readFileSync(join(wt, ".env"), "utf8")).toBe("PORT=3000\n");
			expect(readFileSync(join(wt, ".env.local"), "utf8")).toBe(
				"EXISTING=keep\n",
			);
			if (process.platform !== "win32") {
				chmodSync(join(root, ".env"), 0o644);
				expect(statSync(join(wt, ".env")).mode & 0o777).toBe(0o600);
			}
		} finally {
			rmSync(wt, { recursive: true, force: true });
		}
	});

	test("detectPackageManager prefers lockfiles and falls back cleanly", async () => {
		expect(await detectPackageManager(root)).toBe("npm");
		writeFileSync(
			join(root, "package.json"),
			JSON.stringify({ name: "demo", packageManager: "pnpm@9.0.0" }),
		);
		expect(await detectPackageManager(root)).toBe("pnpm");
		writeFileSync(join(root, "yarn.lock"), "");
		expect(await detectPackageManager(root)).toBe("yarn");
		writeFileSync(join(root, "bun.lock"), "");
		expect(await detectPackageManager(root)).toBe("bun");
	});

	test("detectRepoScripts parses package.json, Makefile, and justfile safely", async () => {
		writeFileSync(join(root, "bun.lock"), "");
		writeFileSync(
			join(root, "package.json"),
			JSON.stringify({
				name: "app",
				scripts: {
					test: "bun test",
					build: "bun run build",
					"--bad-flag": "echo no",
				},
			}),
		);
		writeFileSync(
			join(root, "Makefile"),
			`.PHONY: all clean\nall:\n\t@echo building\ncheck-lint: deps\n\t@echo lint\n%.o: %.c\n\techo pattern\n`,
		);
		writeFileSync(
			join(root, "justfile"),
			`set shell := ["sh", "-cu"]\n# comment\ndev:\n\techo dev\nverify target='all':\n\techo verify\n`,
		);

		const scripts = await detectRepoScripts(root);
		expect(scripts.map((s) => `${s.id}:${s.runner}`)).toEqual([
			"pkg:test:bun",
			"pkg:build:bun",
			"make:all:make",
			"make:check-lint:make",
			"just:dev:just",
			"just:verify:just",
		]);
	});

	test("runRepoScript enforces detected script allowlist and truncates oversized output", async () => {
		writeFileSync(join(root, "bun.lock"), "");
		writeFileSync(
			join(root, "package.json"),
			JSON.stringify({
				name: "app",
				scripts: {
					noisy: "bun -e \"console.log('a'.repeat(1500))\"",
					fail: 'bun -e "process.exit(3)"',
				},
			}),
		);
		await expect(
			runRepoScript(root, "pkg:does-not-exist"),
		).rejects.toMatchObject({
			code: "not_found",
		});

		const noisy = await runRepoScript(root, "pkg:noisy", {
			maxOutputBytes: 200,
			timeoutMs: 10_000,
		});
		expect(noisy.ok).toBe(true);
		expect(noisy.exitCode).toBe(0);
		expect(noisy.stdout).toContain("...[truncated]");

		const failing = await runRepoScript(root, "pkg:fail", {
			timeoutMs: 10_000,
		});
		expect(failing.ok).toBe(false);
		expect(failing.exitCode).toBe(3);
	});
});
