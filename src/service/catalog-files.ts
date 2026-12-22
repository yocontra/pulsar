import type { Dirent } from "node:fs";
import { open, readdir, stat } from "node:fs/promises";
import { basename, dirname, join } from "node:path";
import type { CommandEntry, CommandSource } from "../http/wire.ts";

const MAX_FILE = 64 * 1024;

export function frontmatter(text: string): Record<string, string> {
	const out: Record<string, string> = {};
	if (!text.startsWith("---")) return out;
	const end = text.indexOf("\n---", 3);
	if (end < 0) return out;
	const lines = text
		.slice(text.indexOf("\n") + 1, end)
		.split("\n")
		.map((line) => line.replace(/\r$/, ""));
	for (let i = 0; i < lines.length; i++) {
		const m = /^([A-Za-z][\w-]*):\s*(.*)$/.exec(lines[i]!);
		if (!m) continue;
		let value = m[2]!.trim();
		if (
			value === "" ||
			value === ">" ||
			value === "|" ||
			/^[>|][-+]?$/.test(value)
		) {
			const block: string[] = [];
			while (i + 1 < lines.length && /^\s+\S/.test(lines[i + 1]!))
				block.push(lines[++i]!.trim());
			value = block.join(value.startsWith("|") ? "\n" : " ");
		}
		if (/^(["']).*\1$/.test(value)) value = value.slice(1, -1);
		out[m[1]!.toLowerCase()] = value;
	}
	return out;
}

export function oneLine(s: string | undefined): string {
	const t = (s ?? "").replace(/\s+/g, " ").trim();
	return t.length > 200 ? `${t.slice(0, 197)}…` : t;
}

export async function readText(
	path: string,
	limit = MAX_FILE,
): Promise<string | null> {
	try {
		const s = await stat(path);
		if (!s.isFile()) return null;
		const file = await open(path, "r");
		try {
			const buf = Buffer.alloc(Math.min(s.size, limit));
			const { bytesRead } = await file.read(buf, 0, buf.length, 0);
			return buf.toString("utf8", 0, bytesRead);
		} finally {
			await file.close();
		}
	} catch {
		return null;
	}
}

export async function entries(dir: string): Promise<Dirent[]> {
	try {
		return await readdir(dir, { withFileTypes: true });
	} catch {
		return [];
	}
}

export async function skillFilesIn(
	dir: string,
	source: CommandSource,
	opts: { prefix?: string; plugin?: string; userOnlySkills?: Set<string> } = {},
): Promise<Array<CommandEntry & { path: string }>> {
	const out: Array<CommandEntry & { path: string }> = [];
	for (const entry of await entries(dir)) {
		if (!entry.isDirectory() && !entry.isSymbolicLink()) continue;
		const path = join(dir, entry.name, "SKILL.md");
		const skill = await skillFile(path, source, opts);
		if (skill) out.push(skill);
	}
	return out;
}

export async function skillFile(
	path: string,
	source: CommandSource,
	opts: { prefix?: string; plugin?: string; userOnlySkills?: Set<string> } = {},
): Promise<(CommandEntry & { path: string }) | null> {
	const text = await readText(path);
	if (text === null) return null;
	const fm = frontmatter(text);
	if (fm["user-invocable"] === "false") return null;
	const own =
		fm.name && /^[\w:.-]{1,128}$/.test(fm.name)
			? fm.name
			: basename(dirname(path));
	const name = `${opts.prefix ?? ""}${own}`;
	if (fm["disable-model-invocation"]?.toLowerCase() === "true")
		opts.userOnlySkills?.add(name);
	return {
		path,
		name,
		description: oneLine(fm.description),
		source,
		skill: true,
		...(fm["argument-hint"] ? { args: oneLine(fm["argument-hint"]) } : {}),
		...(opts.plugin ? { plugin: opts.plugin } : {}),
	};
}

export async function projectDirs(
	cwd: string,
	home: string,
): Promise<string[]> {
	const out: string[] = [];
	let dir = cwd;
	while (dir !== home) {
		out.push(dir);
		try {
			await stat(join(dir, ".git"));
			break;
		} catch {}
		const up = dirname(dir);
		if (up === dir) break;
		dir = up;
	}
	return out;
}

export async function readJson(path: string): Promise<unknown> {
	const text = await readText(path, 4 * 1024 * 1024);
	if (text === null) return null;
	try {
		return JSON.parse(text);
	} catch {
		return null;
	}
}
