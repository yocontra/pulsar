import { execFileSync } from "node:child_process";
import {
	accessSync,
	constants,
	copyFileSync,
	existsSync,
	mkdirSync,
	readdirSync,
	readFileSync,
	statSync,
	writeFileSync,
} from "node:fs";
import { homedir } from "node:os";
import { delimiter, dirname, extname, isAbsolute, join } from "node:path";
import type {
	JSONPath,
	ModificationOptions,
	ParseError,
} from "jsonc-parser/lib/esm/main.js";
import { platformCommand } from "../win-command-sync.ts";

export type JsoncParser = typeof import("jsonc-parser/lib/esm/main.js");
let jsonc: JsoncParser | null = null;

const HOME = homedir();

export const tilde = (path: string): string => path.replace(HOME, "~");

// launchd omits user install directories from the service PATH.
export function harnessPath(home = homedir()) {
	return [
		...(process.env.PATH ?? "").split(delimiter).filter(isAbsolute),
		...[".local/bin", ".bun/bin", "bin", ".npm-global/bin"].map((dir) =>
			join(home, dir),
		),
	].join(delimiter);
}

export function which(
	cmd: string,
	path = process.env.PATH ?? "",
): string | null {
	const win = process.platform === "win32";
	const pathexts = (process.env.PATHEXT || ".COM;.EXE;.BAT;.CMD")
		.split(";")
		.filter(Boolean);
	const exts = win
		? extname(cmd)
			? ["", ...pathexts]
			: [...pathexts, ""]
		: [""];
	for (const dir of path.split(delimiter)) {
		if (!dir) continue;
		for (const ext of exts) {
			const full = join(dir, cmd + ext);
			try {
				if (!win) accessSync(full, constants.X_OK);
				if (statSync(full).isFile()) return full;
			} catch {}
		}
	}
	return null;
}

export const exists = (path: string) => existsSync(path);

export function listDir(path: string) {
	try {
		return readdirSync(path);
	} catch {
		return [];
	}
}

export function useJsonc(parser: JsoncParser) {
	jsonc = parser;
}

function parser() {
	if (!jsonc) throw new Error("setup: loadJsonc() must run first");
	return jsonc;
}

const FORMAT: ModificationOptions = {
	formattingOptions: { insertSpaces: true, tabSize: 2, eol: "\n" },
};
const backedUp = new Set<string>();

function backup(file: string): string | null {
	if (!existsSync(file) || backedUp.has(file)) return null;
	const stamp = new Date()
		.toISOString()
		.replace(/[-:]/g, "")
		.replace(/\..+/, "");
	const base = `${file}.bak-pulsar-${stamp}`;
	for (let i = 0; ; i++) {
		const dest = i ? `${base}-${i}` : base;
		try {
			copyFileSync(file, dest, constants.COPYFILE_EXCL);
			backedUp.add(file);
			return dest;
		} catch (error) {
			if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
		}
	}
}

export function readJsonc(file: string, strict = false): unknown {
	if (!existsSync(file)) return undefined;
	const errors: ParseError[] = [];
	const value = parser().parse(readFileSync(file, "utf8"), errors, {
		allowTrailingComma: true,
	});
	if (strict && errors.length) throw new Error(`Invalid JSON in ${file}`);
	return value;
}

export function getPath(value: unknown, path: JSONPath): unknown {
	let current = value;
	for (const key of path) {
		if (!current || typeof current !== "object") return undefined;
		current = (current as Record<string | number, unknown>)[key];
	}
	return current;
}

export function editJson(file: string, path: JSONPath, value: unknown) {
	const { applyEdits, modify, parse } = parser();
	const text = existsSync(file) ? readFileSync(file, "utf8") : "{}\n";
	if (
		value === undefined &&
		getPath(parse(text, [], { allowTrailingComma: true }), path) === undefined
	)
		return;
	let next = applyEdits(text, modify(text, path, value, FORMAT));
	if (value === undefined) {
		for (let depth = path.length - 1; depth > 0; depth--) {
			const parentPath = path.slice(0, depth);
			const parent = getPath(
				parse(next, [], { allowTrailingComma: true }),
				parentPath,
			);
			if (
				!parent ||
				typeof parent !== "object" ||
				Object.keys(parent).length > 0
			)
				break;
			next = applyEdits(next, modify(next, parentPath, undefined, FORMAT));
		}
	}
	if (text === next) return;
	backup(file);
	mkdirSync(dirname(file), { recursive: true });
	writeFileSync(file, next);
}

export function runCli(cmd: string, args: string[], env = process.env): string {
	const run = platformCommand(cmd, args, { env });
	return execFileSync(run.cmd, run.args, {
		env,
		windowsHide: true,
		...(run.windowsVerbatimArguments && { windowsVerbatimArguments: true }),
		encoding: "utf8",
		stdio: ["ignore", "pipe", "pipe"],
		timeout: 60_000,
	});
}

export function tryCli(cmd: string, args: string[], env = process.env) {
	try {
		runCli(cmd, args, env);
		return true;
	} catch {
		return false;
	}
}

// TOML permits spaces in a table header and a comment after it.
function tomlHeader(lines: string[], section: string): number {
	const name = section
		.split(".")
		.map((part) => part.replace(/[.*+?^${}()|[\]\\]/g, "\\$&"))
		.join("\\s*\\.\\s*");
	const header = new RegExp(`^\\s*\\[\\s*${name}\\s*\\]\\s*(#.*)?$`);
	return lines.findIndex((l) => header.test(l));
}

/** The line of the next section header, or the end of the file. */
function tomlSectionEnd(lines: string[], header: number): number {
	const end = lines.findIndex((l, i) => i > header && /^\s*\[/.test(l));
	return end === -1 ? lines.length : end;
}

export function tomlSection(
	file: string,
	section: string,
): Record<string, string> | null {
	if (!existsSync(file)) return null;
	const lines = readFileSync(file, "utf8").split("\n");
	const header = tomlHeader(lines, section);
	if (header === -1) return null;
	const out: Record<string, string> = {};
	for (const line of lines.slice(header + 1)) {
		if (/^\s*\[/.test(line)) break;
		const m = /^\s*([\w.-]+)\s*=\s*(.*?)\s*$/.exec(line);
		if (m) out[m[1]!] = m[2]!;
	}
	return out;
}

export function setTomlKey(
	file: string,
	section: string,
	key: string,
	value: string,
) {
	if (!existsSync(file)) return;
	const lines = readFileSync(file, "utf8").split("\n");
	const header = tomlHeader(lines, section);
	if (header === -1) return;
	const end = tomlSectionEnd(lines, header);
	const keyPattern = new RegExp(
		`^\\s*${key.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}\\s*=`,
	);
	const existing = lines.findIndex(
		(l, i) => i > header && i < end && keyPattern.test(l),
	);
	const line = `${key} = ${value}`;
	if (existing !== -1) {
		if (lines[existing] === line) return;
		lines[existing] = line;
	} else lines.splice(header + 1, 0, line);
	backup(file);
	writeFileSync(file, lines.join("\n"));
}

export function writeTomlSection(
	file: string,
	section: string,
	entries: Record<string, string>,
) {
	const had = existsSync(file);
	const lines = had ? readFileSync(file, "utf8").split("\n") : [];
	const headerText = `[${section}]`;
	const bodyLines = Object.entries(entries).map(([k, v]) => `${k} = ${v}`);
	const header = tomlHeader(lines, section);
	let next: string;
	if (header !== -1) {
		let end = tomlSectionEnd(lines, header);
		while (end > header + 1 && lines[end - 1]?.trim() === "") end--;
		const updated = [
			...lines.slice(0, header + 1),
			...bodyLines,
			...lines.slice(end),
		];
		next = updated.join("\n");
	} else {
		const trimmed = [...lines];
		while (trimmed.length && trimmed.at(-1)?.trim() === "") trimmed.pop();
		if (trimmed.length) trimmed.push("");
		trimmed.push(headerText, ...bodyLines, "");
		next = trimmed.join("\n");
	}
	if (had && lines.join("\n") === next) return;
	if (had) backup(file);
	mkdirSync(dirname(file), { recursive: true });
	writeFileSync(file, next);
}

export function removeTomlSection(file: string, section: string) {
	if (!existsSync(file)) return;
	const text = readFileSync(file, "utf8");
	const lines = text.split("\n");
	const header = tomlHeader(lines, section);
	if (header === -1) return;
	const end = tomlSectionEnd(lines, header);
	let start = header;
	while (start > 0 && lines[start - 1]?.trim() === "" && end < lines.length) {
		start--;
	}
	const updated = [...lines.slice(0, start), ...lines.slice(end)];
	const next = updated.join("\n").replace(/^\n+/, "");
	if (text === next) return;
	backup(file);
	writeFileSync(file, next);
}
