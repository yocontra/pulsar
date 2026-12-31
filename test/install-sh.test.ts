import { expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import {
	existsSync,
	mkdirSync,
	readdirSync,
	readFileSync,
	rmSync,
	symlinkSync,
	writeFileSync,
} from "node:fs";
import { join } from "node:path";
import { withTempDir } from "./helpers.ts";

const script = join(import.meta.dir, "..", "install.sh"),
	NAME = "node-v99.0.0-linux-x64",
	sh = (file: string, body: string) =>
		writeFileSync(file, `#!/bin/sh\n${body}\n`, { mode: 0o755 });

// The script ends in `exec npx pulsar@latest setup`: PATH holds only stubs, so
// no run can reach a real node, npx or curl.
test.skipIf(process.platform === "win32")(
	"install.sh replaces a partial private Node and leaves none after a failed download",
	() =>
		withTempDir("pulsar-install-sh-", (tmp) => {
			const bin = join(tmp, "bin"),
				log = join(tmp, "log"),
				tarball = join(tmp, "node.tar.gz"),
				src = join(tmp, "src", NAME, "bin");
			mkdirSync(bin);
			mkdirSync(src, { recursive: true });
			for (const tool of [
				"cat",
				"gzip",
				"mkdir",
				"mktemp",
				"mv",
				"rm",
				"tar",
			]) {
				const real = Bun.which(tool);
				if (real) symlinkSync(real, join(bin, tool));
			}
			sh(join(bin, "node"), "echo 18.0.0");
			sh(
				join(bin, "uname"),
				'case "$1" in -s) echo Linux ;; -m) echo x86_64 ;; esac',
			);
			sh(
				join(bin, "curl"),
				'echo curl >> "$LOG"\ncat "$TARBALL"\nexit "$CURL_EXIT"',
			);
			sh(join(bin, "npx"), 'echo "system $*" >> "$LOG"');
			sh(join(src, "node"), "echo 99.0.0");
			sh(join(src, "npx"), 'echo "private $*" >> "$LOG"');
			expect(
				spawnSync("tar", ["-czf", tarball, "-C", join(tmp, "src"), NAME])
					.status,
			).toBe(0);
			const install = (data: string, extra: Record<string, string> = {}) => {
				writeFileSync(log, "");
				const r = spawnSync(Bun.which("bash")!, [script, "--yes"], {
					encoding: "utf8",
					stdio: ["ignore", "pipe", "pipe"],
					timeout: 30_000,
					env: {
						PATH: bin,
						HOME: join(tmp, "home"),
						XDG_DATA_HOME: data,
						PULSAR_NODE_VERSION: "99.0.0",
						LOG: log,
						TARBALL: tarball,
						CURL_EXIT: "0",
						...extra,
					},
				});
				return { code: r.status, log: readFileSync(log, "utf8") };
			};

			const partial = join(tmp, "partial"),
				left = join(partial, "pulsar", NAME, "bin");
			mkdirSync(left, { recursive: true });
			sh(join(left, "node"), "exit 1");
			expect(install(partial)).toEqual({
				code: 0,
				log: "curl\nprivate --yes pulsar@latest setup --yes\n",
			});

			const failed = join(tmp, "failed");
			expect(install(failed, { CURL_EXIT: "22" }).code).not.toBe(0);
			expect([
				existsSync(join(failed, "pulsar", NAME)),
				readdirSync(join(failed, "pulsar")),
			]).toEqual([false, []]);
			expect(install(failed).log).toBe(
				"curl\nprivate --yes pulsar@latest setup --yes\n",
			);
			expect(install(failed).log).toBe(
				"private --yes pulsar@latest setup --yes\n",
			);

			// A recent system Node without npx cannot run the setup.
			sh(join(bin, "node"), "echo 99.0.0");
			expect(install(failed).log).toBe(
				"system --yes pulsar@latest setup --yes\n",
			);
			rmSync(join(bin, "npx"));
			expect(install(failed)).toEqual({
				code: 0,
				log: "private --yes pulsar@latest setup --yes\n",
			});
		}),
);
