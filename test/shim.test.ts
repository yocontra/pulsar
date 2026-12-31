import { afterAll, describe, expect, test } from "bun:test";
import { execFileSync } from "node:child_process";
import {
	existsSync,
	mkdirSync,
	mkdtempSync,
	readFileSync,
	readlinkSync,
	rmSync,
	statSync,
	symlinkSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { delimiter, join } from "node:path";
import {
	onPath,
	ownsShim,
	pathAdvice,
	pathHint,
	removeShim,
	shimPath,
	shimScript,
	shimStatus,
	shimTarget,
	writeShim,
} from "../src/setup-kit/shim.ts";
import { platformCommand } from "../src/win-command-sync.ts";

const dirs: string[] = [];
const tmp = () => {
	const d = mkdtempSync(join(tmpdir(), "pulsar-shim-"));
	dirs.push(d);
	return d;
};
afterAll(() => {
	for (const d of dirs) rmSync(d, { recursive: true, force: true });
});

describe("pulsar command shim", () => {
	test("runs given node/cli, handles odd paths, and refuses non-Pulsar scripts or symlinks", () => {
		const home = tmp();
		const cli = join(home, "it's here", "cli.js");
		mkdirSync(join(home, "it's here"));
		writeFileSync(cli, "console.log(JSON.stringify(process.argv.slice(2)))");
		writeShim(process.execPath, cli, home);
		const path = shimPath(home);
		if (process.platform !== "win32")
			expect(statSync(path).mode & 0o111).toBeGreaterThan(0);
		expect(shimTarget(path)).toEqual({ node: process.execPath, cli });
		const run = platformCommand(path, ["ls", "a b"]);
		expect(
			JSON.parse(
				execFileSync(run.cmd, run.args, {
					encoding: "utf8",
					...(run.windowsVerbatimArguments
						? { windowsVerbatimArguments: true }
						: {}),
				}),
			),
		).toEqual(["ls", "a b"]);
		removeShim(path);
		expect(() => statSync(path)).toThrow();

		const home2 = tmp();
		const p2 = shimPath(home2);
		mkdirSync(join(home2, ".local", "bin"), { recursive: true });
		writeFileSync(p2, "#!/bin/sh\necho mine\n");
		expect(ownsShim(p2)).toBe(false);
		expect(() => writeShim(process.execPath, "/x/cli.js", home2)).toThrow(
			/not Pulsar's/,
		);
		removeShim(p2);
		expect(readFileSync(p2, "utf8")).toContain("echo mine");
		expect(shimScript("/n", "/c")).toContain(
			process.platform === "win32" ? '"/n" "/c" %*' : "exec '/n' '/c' \"$@\"",
		);

		const home3 = tmp();
		const p3 = shimPath(home3);
		const target = join(home3, "other-cli");
		mkdirSync(join(home3, ".local", "bin"), { recursive: true });
		symlinkSync(target, p3);
		expect(() => writeShim(process.execPath, "/cli.js", home3)).toThrow(
			/not Pulsar's/,
		);
		removeShim(p3);
		expect(readlinkSync(p3)).toBe(target);
		expect(existsSync(target)).toBe(false);
	});

	test("PATH check, shell hints, and ~/.profile advice", () => {
		expect(onPath("/h/.local/bin", `/usr/bin${delimiter}/h/.local/bin/`)).toBe(
			true,
		);
		expect(onPath("/h/.local/bin", `/usr/bin${delimiter}/bin`)).toBe(false);
		expect(pathHint("/bin/zsh", "darwin")).toEqual({
			command: "echo 'export PATH=\"$HOME/.local/bin:$PATH\"' >> ~/.zshrc",
			file: "~/.zshrc",
		});
		expect(pathHint("/bin/bash", "darwin").file).toBe("~/.bash_profile");
		expect(pathHint("/usr/bin/bash", "linux").file).toBe("~/.bashrc");
		expect(pathHint("/usr/bin/fish", "linux").command).toBe(
			"fish_add_path ~/.local/bin",
		);
		expect(pathHint("", "linux").file).toBe("~/.profile");

		const home = tmp();
		expect(pathAdvice(home)).toContain("export PATH");
		writeFileSync(
			join(home, ".profile"),
			'if [ -d "$HOME/.local/bin" ] ; then\n    PATH="$HOME/.local/bin:$PATH"\nfi\n',
		);
		expect(pathAdvice(home, "/bin/bash")).toContain("new login shell");
		expect(pathAdvice(home, "/bin/sh")).toContain("new login shell");
		// zsh and fish do not read ~/.profile, and bash reads only its own file.
		expect(pathAdvice(home, "/bin/zsh")).toContain("~/.zshrc");
		expect(pathAdvice(home, "/usr/bin/fish")).toContain("fish_add_path");
		writeFileSync(join(home, ".bash_profile"), "");
		expect(pathAdvice(home, "/bin/bash")).toContain("export PATH");
	});

	test("doctor does not accept ~/.profile for zsh", () => {
		const home = tmp();
		const cli = join(home, "cli.js");
		writeFileSync(cli, "");
		writeShim(process.execPath, cli, home);
		writeFileSync(join(home, ".profile"), "PATH=$HOME/.local/bin:$PATH\n");
		expect(shimStatus(home, "/usr/bin", "/bin/zsh").ok).toBe(false);
		expect(shimStatus(home, "/usr/bin", "/bin/sh").ok).toBe(true);
	});
});
