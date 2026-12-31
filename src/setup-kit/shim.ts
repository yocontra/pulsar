import {
	chmodSync,
	existsSync,
	lstatSync,
	mkdirSync,
	readFileSync,
	rmSync,
	writeFileSync,
} from "node:fs";
import { homedir } from "node:os";
import { basename, delimiter, join } from "node:path";
import { which } from "./files.ts";

const SHIM_MARKER = "# pulsar shim: written by `pulsar setup`";

const WINDOWS = process.platform === "win32";
const MAC = process.platform === "darwin";

export function binDir(home = homedir()): string {
	return join(home, ".local", "bin");
}

export function shimPath(
	home = homedir(),
	platform = process.platform,
): string {
	return join(binDir(home), platform === "win32" ? "pulsar.cmd" : "pulsar");
}

export function shimScript(
	node: string,
	cli: string,
	platform = process.platform,
): string {
	if (platform === "win32")
		return `@echo off\r\nrem ${SHIM_MARKER}\r\n"${node}" "${cli}" %*\r\n`;
	return `#!/bin/sh\n${SHIM_MARKER}\nexec ${sq(node)} ${sq(cli)} "$@"\n`;
}

const sq = (s: string) => `'${s.replace(/'/g, `'\\''`)}'`;

export function ownsShim(path: string): boolean {
	try {
		const entry = lstatSync(path, { throwIfNoEntry: false });
		if (!entry) return true;
		return entry.isFile() && readFileSync(path, "utf8").includes(SHIM_MARKER);
	} catch {
		return false;
	}
}

export function writeShim(node: string, cli: string, home = homedir()) {
	const path = shimPath(home);
	if (!ownsShim(path))
		throw new Error(`${path} exists and is not Pulsar's; left it alone`);
	mkdirSync(binDir(home), { recursive: true });
	writeFileSync(path, shimScript(node, cli));
	if (!WINDOWS) chmodSync(path, 0o755);
}

export function shimIsCurrent(
	node: string,
	cli: string,
	home = homedir(),
): boolean {
	try {
		const path = shimPath(home);
		const entry = lstatSync(path);
		return (
			entry.isFile() &&
			(WINDOWS || (entry.mode & 0o111) === 0o111) &&
			readFileSync(path, "utf8") === shimScript(node, cli)
		);
	} catch {
		return false;
	}
}

export function removeShim(path: string) {
	if (existsSync(path) && ownsShim(path)) rmSync(path, { force: true });
}

export function onPath(dir: string, path = process.env.PATH ?? ""): boolean {
	const norm = (s: string) => {
		const stripped = s.replace(/[\\/]+$/, "");
		return WINDOWS ? stripped.toLowerCase() : stripped;
	};
	const want = norm(dir);
	return path.split(delimiter).some((p) => norm(p) === want);
}

export function pathHint(
	shell = process.env.SHELL ?? "",
	platform = process.platform,
): { command: string; file: string } {
	const name = basename(shell);
	if (name === "fish")
		return {
			command: "fish_add_path ~/.local/bin",
			file: "~/.config/fish (universal variable)",
		};
	const line = `export PATH="$HOME/.local/bin:$PATH"`;
	if (name === "bash") {
		const file = platform === "darwin" ? "~/.bash_profile" : "~/.bashrc";
		return { command: `echo '${line}' >> ${file}`, file };
	}
	if (name === "zsh" || platform === "darwin")
		return { command: `echo '${line}' >> ~/.zshrc`, file: "~/.zshrc" };
	return { command: `echo '${line}' >> ~/.profile`, file: "~/.profile" };
}

// Only sh-like shells read ~/.profile, and bash prefers its own login files.
function readsProfile(home: string, shell: string): boolean {
	const name = basename(shell);
	if (name === "bash")
		return ![".bash_profile", ".bash_login"].some((f) =>
			existsSync(join(home, f)),
		);
	return name ? /^(sh|dash|ash|ksh)$/.test(name) : !MAC;
}

function profileAddsBin(home: string, shell: string): boolean {
	if (!readsProfile(home, shell)) return false;
	try {
		return readFileSync(join(home, ".profile"), "utf8").includes(".local/bin");
	} catch {
		return false;
	}
}

export function pathAdvice(
	home = homedir(),
	shell = process.env.SHELL ?? "",
): string {
	if (profileAddsBin(home, shell))
		return "~/.profile adds it at login: open a new login shell (or log in again)";
	const hint = pathHint(shell);
	return `add it (${hint.file}), then open a new terminal:\n    ${hint.command}`;
}

export function shimTarget(path: string): { node: string; cli: string } | null {
	try {
		const text = readFileSync(path, "utf8");
		const cmd = /^"([^"\r\n]+)" "([^"\r\n]+)" %\*$/m.exec(text);
		if (cmd) return { node: cmd[1]!, cli: cmd[2]! };
		const m = /^exec '((?:[^']|'\\'')*)' '((?:[^']|'\\'')*)' "\$@"$/m.exec(
			text,
		);
		if (!m) return null;
		const un = (s: string) => s.replace(/'\\''/g, "'");
		return { node: un(m[1]!), cli: un(m[2]!) };
	} catch {
		return null;
	}
}

export function shimStatus(
	home = homedir(),
	envPath = process.env.PATH ?? "",
	shell = process.env.SHELL ?? "",
): { ok: boolean; message: string } {
	const path = shimPath(home);
	const resolved = which("pulsar", envPath);
	const ours = existsSync(path) && ownsShim(path);
	if (!ours)
		return resolved
			? { ok: true, message: `\`pulsar\` command: ${tildeOf(resolved, home)}` }
			: {
					ok: false,
					message:
						"no `pulsar` command on PATH: run `npx pulsar setup` to add one",
				};
	const target = shimTarget(path);
	if (!target || !existsSync(target.node) || !existsSync(target.cli))
		return {
			ok: false,
			message: `${tildeOf(path, home)} points at a node or pulsar copy that is gone: run \`npx pulsar setup\` again`,
		};
	if (!onPath(binDir(home), envPath))
		return {
			ok: profileAddsBin(home, shell),
			message: `${tildeOf(binDir(home), home)} is not on PATH here, so \`pulsar\` won't run yet: ${pathAdvice(home, shell).replace(/\n\s+/, " ")}`,
		};
	const samePath =
		resolved &&
		(WINDOWS
			? resolved.toLowerCase() === path.toLowerCase()
			: resolved === path);
	if (resolved && !samePath)
		return {
			ok: true,
			message: `\`pulsar\` command: ${tildeOf(resolved, home)} comes first on PATH (setup's is ${tildeOf(path, home)})`,
		};
	return { ok: true, message: `\`pulsar\` command: ${tildeOf(path, home)}` };
}

const tildeOf = (p: string, home: string) =>
	p.startsWith(home) ? `~${p.slice(home.length)}` : p;
