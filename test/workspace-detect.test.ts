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
	runConfiguredSetupCommand,
	runRepoScript,
} from "../src/service/workspace-detect.ts";
import { until } from "./helpers.ts";

const alive = (pid: number) => {
	try {
		process.kill(pid, 0);
		return true;
	} catch {
		return false;
	}
};

let root = "";
beforeEach(() => {
	root = mkdtempSync(join(tmpdir(), "pulsar-ws-detect-"));
});
afterEach(() => {
	rmSync(root, { recursive: true, force: true });
});

describe("workspace detection", () => {
	test("detectEnvFiles skips symlinks/oversized/prod; copy sets 0600 and preserves existing", async () => {
		const target = join(root, "secret.txt");
		writeFileSync(target, "TOP_SECRET=1\n");
		writeFileSync(join(root, ".env"), "PORT=3000\n");
		writeFileSync(join(root, ".env.local"), "DEBUG=1\n");
		writeFileSync(join(root, ".env.production"), "PROD_KEY=nope\n");
		writeFileSync(join(root, ".env.prod"), "PROD=1\n");
		if (process.platform !== "win32")
			symlinkSync(target, join(root, ".env.test"));
		writeFileSync(
			join(root, ".env.development"),
			`BIG=${"x".repeat(260 * 1024)}\n`,
		);

		expect(await detectEnvFiles(root)).toEqual([".env", ".env.local"]);
		const wt = mkdtempSync(join(tmpdir(), "pulsar-ws-wt-"));
		try {
			writeFileSync(join(wt, ".env.local"), "EXISTING=keep\n");
			expect(await copyDetectedEnvFiles(root, wt)).toEqual([".env"]);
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

	test("detectPackageManager, detectRepoScripts, and runRepoScript allowlist/truncation", async () => {
		expect(await detectPackageManager(root)).toBe("npm");
		writeFileSync(
			join(root, "package.json"),
			JSON.stringify({
				name: "app",
				packageManager: "pnpm@9.0.0",
				scripts: {
					test: "bun test",
					build: "bun run build",
					"--bad-flag": "echo no",
					noisy: "bun -e \"console.log('a'.repeat(1500))\"",
					fail: 'bun -e "process.exit(3)"',
				},
			}),
		);
		expect(await detectPackageManager(root)).toBe("pnpm");
		writeFileSync(join(root, "yarn.lock"), "");
		expect(await detectPackageManager(root)).toBe("yarn");
		writeFileSync(join(root, "bun.lock"), "");
		expect(await detectPackageManager(root)).toBe("bun");

		writeFileSync(
			join(root, "Makefile"),
			".PHONY: all\nall:\n\t@echo b\ncheck-lint: deps\n\t@echo l\n%.o: %.c\n\techo p\n",
		);
		writeFileSync(
			join(root, "justfile"),
			'set shell := ["sh", "-cu"]\n# c\ndev:\n\techo d\nverify target=\'all\':\n\techo v\n' +
				"test: dev verify\n\techo t\n@quiet:\n\techo q\n" +
				'serve url="http://x:1" *rest: dev # local\n\techo s\nport := "1"\n',
		);
		expect(
			(await detectRepoScripts(root)).map((s) => `${s.id}:${s.runner}`),
		).toEqual([
			"pkg:test:bun",
			"pkg:build:bun",
			"pkg:noisy:bun",
			"pkg:fail:bun",
			"make:all:make",
			"make:check-lint:make",
			"just:dev:just",
			"just:verify:just",
			"just:test:just",
			"just:quiet:just",
			"just:serve:just",
		]);

		await expect(
			runRepoScript(root, "pkg:does-not-exist"),
		).rejects.toMatchObject({ code: "not_found" });
		const noisy = await runRepoScript(root, "pkg:noisy", {
			maxOutputBytes: 200,
			timeoutMs: 10_000,
		});
		expect(noisy).toMatchObject({ ok: true, exitCode: 0 });
		expect(noisy.stdout).toContain("...[truncated]");
		expect(
			await runRepoScript(root, "pkg:fail", { timeoutMs: 10_000 }),
		).toMatchObject({ ok: false, exitCode: 3 });
	});

	test.skipIf(process.platform === "win32")(
		"a timeout ends the run and the descendants that hold the pipes",
		async () => {
			const run = await runConfiguredSetupCommand(
				root,
				"sleep 9 & echo $!; wait",
				300,
			);
			const pid = Number(run.stdout.trim());
			expect(run).toMatchObject({
				ok: false,
				stderr: expect.stringContaining("timed out after 300ms"),
			});
			expect(run.durationMs).toBeLessThan(4000);
			expect(pid).toBeGreaterThan(0);
			await until(() => !alive(pid));
		},
		15_000,
	);
});
