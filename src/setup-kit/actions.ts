import {
	cpSync,
	existsSync,
	lstatSync,
	mkdirSync,
	readdirSync,
	readFileSync,
	readlinkSync,
	rmSync,
	writeFileSync,
} from "node:fs";
import { dirname, join, resolve } from "node:path";
import { isDeepStrictEqual } from "node:util";
import {
	editJson,
	getPath,
	readJsonc,
	removeTomlSection,
	tilde,
	tomlSection,
	tryCli,
	writeTomlSection,
} from "./files.ts";
import { dirFingerprint } from "./fingerprint.ts";
import { removeShim } from "./shim.ts";

export interface SetupContext {
	node: string;
	installDir: string;
	cli: string;
	skillsRoot: string;
	skillsOrigin?: string;
	skills: string[];
	mcp: boolean;
	skillsDir: string | null;
}

export type Undo =
	| { type: "json"; file: string; path: string[] }
	| { type: "json-array-items"; file: string; path: string[]; items: string[] }
	| {
			type: "cli";
			cmd: string;
			args: string[];
			profile?: Record<string, string | null>;
	  }
	| { type: "dir"; path: string }
	| { type: "owned-text"; path: string; content: string; previous?: string[] }
	| {
			type: "hook";
			file: string;
			event: string;
			marker: string;
			group?: string;
			matcher?: string;
	  }
	| { type: "shim"; path: string }
	| { type: "toml-section"; file: string; section: string };

const profileKeys = {
	claude: ["CLAUDE_CONFIG_DIR"],
	codex: ["CODEX_HOME"],
	omp: ["OMP_PROFILE", "PI_PROFILE", "PI_CONFIG_DIR", "PI_CODING_AGENT_DIR"],
	pi: ["PI_CODING_AGENT_DIR"],
} as const;

export function cliUndo(cmd: keyof typeof profileKeys, args: string[]): Undo {
	return {
		type: "cli",
		cmd,
		args,
		profile: Object.fromEntries(
			profileKeys[cmd].map((key) => [key, process.env[key] ?? null]),
		),
	};
}

export type ActionKind =
	| "mcp"
	| "hook"
	| "skill"
	| "extension"
	| "setting"
	| "command";

export interface Action {
	client: string;
	kind: ActionKind;
	describe: string;
	apply: () => void;
	undo: Undo;
	check?: () => boolean;
}

export function isCurrent(action: Action): boolean {
	try {
		return action.check?.() ?? false;
	} catch {
		return false;
	}
}

export const mcpCommand = (ctx: SetupContext) => ({
	command: ctx.node,
	args: [ctx.cli, "mcp"],
});

export function jsonAction(
	client: string,
	file: string,
	path: string[],
	value: unknown,
	kind: ActionKind = "setting",
): Action {
	return {
		client,
		kind,
		describe: `set ${path.join(".")} in ${tilde(file)}`,
		apply: () => editJson(file, path, value),
		undo: { type: "json", file, path },
		check: () => isDeepStrictEqual(getPath(readJsonc(file, true), path), value),
	};
}

export function tomlSectionAction(
	client: string,
	file: string,
	section: string,
	entries: Record<string, string>,
	describe = `set [${section}] in ${tilde(file)}`,
	kind: ActionKind = "mcp",
): Action {
	return {
		client,
		kind,
		describe,
		apply: () => writeTomlSection(file, section, entries),
		undo: { type: "toml-section", file, section },
		check: () => {
			const current = tomlSection(file, section);
			return (
				!!current && Object.entries(entries).every(([k, v]) => current[k] === v)
			);
		},
	};
}

export function jsonArrayItemsAction(
	client: string,
	file: string,
	path: string[],
	items: string[],
	describe = `add ${items.join(", ")} to ${path.join(".")} in ${tilde(file)}`,
): Action {
	return {
		client,
		kind: "setting",
		describe,
		apply: () => {
			const current = getPath(readJsonc(file, true), path);
			if (
				current !== undefined &&
				(!Array.isArray(current) || current.some((x) => typeof x !== "string"))
			)
				throw new Error(
					`Expected a string list for ${path.join(".")} in ${file}`,
				);
			const existing = Array.isArray(current) ? (current as string[]) : [];
			const next = [...existing];
			for (const item of items) if (!next.includes(item)) next.push(item);
			if (next.length !== existing.length || current === undefined)
				editJson(file, path, next);
		},
		undo: { type: "json-array-items", file, path, items },
		check: () => {
			const current = getPath(readJsonc(file, true), path);
			return Array.isArray(current) && items.every((x) => current.includes(x));
		},
	};
}

const fileMatches = (path: string, contents: readonly string[]) =>
	existsSync(path) &&
	lstatSync(path).isFile() &&
	contents.includes(readFileSync(path, "utf8"));

export function ownedTextAction(
	client: string,
	describe: string,
	path: string,
	content: string,
	previous: readonly string[] = [],
): Action {
	return {
		client,
		kind: "setting",
		describe,
		apply: () => {
			mkdirSync(dirname(path), { recursive: true });
			try {
				writeFileSync(path, content, { flag: "wx" });
			} catch (err) {
				if ((err as NodeJS.ErrnoException).code !== "EEXIST") throw err;
				const current = readFileSync(path, "utf8");
				if (current === content) return;
				if (previous.includes(current)) writeFileSync(path, content);
				else throw new Error(`Preserved existing file at ${path}`);
			}
		},
		undo: {
			type: "owned-text",
			path,
			content,
			...(previous.length && { previous: [...previous] }),
		},
		check: () => fileMatches(path, [content]),
	};
}

export function skillNames(root: string): string[] {
	try {
		const names = readdirSync(root).filter((n) =>
			existsSync(join(root, n, "SKILL.md")),
		);
		if (names.length) return names.sort();
	} catch {}
	return ["pulsar"];
}

export function skillAction(
	client: string,
	dir: string,
	name: string,
	ctx: SetupContext,
): Action {
	const dest = join(dir, name);
	return {
		client,
		kind: "skill",
		describe: `install skill to ${tilde(dest)}`,
		apply: () => {
			rmSync(dest, { recursive: true, force: true });
			mkdirSync(dir, { recursive: true });
			cpSync(join(ctx.skillsRoot, name), dest, { recursive: true });
		},
		undo: { type: "dir", path: dest },
		check: () =>
			skillIsCurrent(dest, join(ctx.skillsOrigin ?? ctx.skillsRoot, name)),
	};
}

export function piPackageIsCurrent(agentDir: string, installDir: string) {
	const packages = getPath(readJsonc(join(agentDir, "settings.json"), true), [
		"packages",
	]);
	if (!Array.isArray(packages)) return false;
	const root = dirname(installDir);
	const ours = packages
		.filter((p): p is string => typeof p === "string" && !p.includes(":"))
		.map((p) => resolve(agentDir, p))
		.filter((p) => p === installDir || dirname(p) === root);
	return ours.length === 1 && ours[0] === installDir;
}

export function ompPluginIsCurrent(pluginsDir: string, installDir: string) {
	const link = readlinkSync(join(pluginsDir, "node_modules", "pulsar"));
	const lock = readJsonc(join(pluginsDir, "omp-plugins.lock.json"), true);
	return (
		resolve(pluginsDir, "node_modules", link) === installDir &&
		getPath(lock, ["plugins", "pulsar", "enabled"]) === true
	);
}

export const skillIsCurrent = (dest: string, source: string) =>
	existsSync(dest) &&
	lstatSync(dest).isDirectory() &&
	dirFingerprint(dest) === dirFingerprint(source);

export const skillFor = (
	client: string,
	defaultDir: string,
	ctx: SetupContext,
): Action[] =>
	ctx.skillsDir
		? []
		: ctx.skills.map((name) => skillAction(client, defaultDir, name, ctx));

type HookGroup = { matcher?: string; hooks?: { command?: string }[] };
type CommandHook = { type: "command"; command: string; timeout: number };

const isRecord = (v: unknown): v is Record<string, unknown> =>
	v !== null && typeof v === "object" && !Array.isArray(v);

const matchCommand = (handler: unknown, marker: string, exact = false) => {
	const cmd = getPath(handler, ["command"]);
	if (typeof cmd !== "string") return false;
	if (!exact) return cmd.includes(marker);
	const t = cmd.trimEnd();
	return t.endsWith(marker) || t.includes(`${marker} `);
};

/** Stricter than `matchCommand`: no arguments may follow the marker. */
const endsWithMarker = (handler: unknown, marker: string) => {
	const cmd = getPath(handler, ["command"]);
	return typeof cmd === "string" && cmd.trimEnd().endsWith(marker);
};

const hookGroups = (file: string, event: string, loose = false) => {
	const list = getPath(readJsonc(file, loose), ["hooks", event]);
	return Array.isArray(list) ? (list as HookGroup[]) : null;
};

const hasHook = (g: HookGroup, marker: string) =>
	!!g?.hooks?.some((h) => matchCommand(h, marker));

// A user can add a handler to Pulsar's group: take out only Pulsar's handler.
const otherHooks = (file: string, event: string, marker: string) =>
	(hookGroups(file, event) ?? []).flatMap((g) => {
		if (!hasHook(g, marker)) return [g];
		const hooks = g.hooks!.filter((h) => !matchCommand(h, marker));
		return hooks.length ? [{ ...g, hooks }] : [];
	});

export function addHook(
	file: string,
	event: string,
	marker: string,
	group: HookGroup & Record<string, unknown>,
) {
	editJson(file, ["hooks", event], [...otherHooks(file, event, marker), group]);
}

export function hookIsCurrent(
	file: string,
	event: string,
	marker: string,
	group: HookGroup & Record<string, unknown>,
) {
	const list = hookGroups(file, event, true);
	const ours = list
		?.filter((g) => hasHook(g, marker))
		.map((g) => ({
			...g,
			hooks: g.hooks!.filter((h) => matchCommand(h, marker)),
		}));
	return ours?.length === 1 && isDeepStrictEqual(ours[0], group);
}

export function removeHook(file: string, event: string, marker: string) {
	if (!hookGroups(file, event)?.some((g) => hasHook(g, marker))) return;
	const rest = otherHooks(file, event, marker);
	editJson(file, ["hooks", event], rest.length ? rest : undefined);
}

function validateHookSection(
	file: string,
	group: string,
	event: string,
	kindLabel: string,
) {
	const settings = readJsonc(file, true);
	if (settings !== undefined && !isRecord(settings))
		throw new Error(`Expected an object in ${file}`);
	const entry = getPath(settings, [group]);
	if (entry !== undefined && !isRecord(entry))
		throw new Error(`Expected an object for ${group} in ${file}`);
	const path = [group, event];
	const existing = getPath(settings, path);
	if (existing !== undefined && !Array.isArray(existing))
		throw new Error(
			`Expected a ${kindLabel} list for ${group}.${event} in ${file}`,
		);
	return { entry, existing, path };
}

export function updateNamedHook(
	file: string,
	group: string,
	event: string,
	marker: string,
	hook?: CommandHook,
) {
	const { existing, path } = validateHookSection(file, group, event, "handler");
	const handlers: unknown[] = existing ?? [];
	const installed: number[] = [];
	for (const [i, h] of handlers.entries()) {
		if (endsWithMarker(h, marker)) installed.push(i);
	}
	if (hook) {
		const primary = installed.shift();
		if (primary === undefined)
			editJson(file, existing ? [...path, -1] : path, existing ? hook : [hook]);
		else if (JSON.stringify(handlers[primary]) !== JSON.stringify(hook))
			editJson(file, [...path, primary], hook);
	}
	for (const i of installed.reverse()) editJson(file, [...path, i], undefined);
}

export function namedHookIsCurrent(
	file: string,
	group: string,
	event: string,
	marker: string,
	hook: CommandHook,
) {
	const list = getPath(readJsonc(file, true), [group, event]);
	if (!Array.isArray(list)) return false;
	const ours = list.filter((h) => endsWithMarker(h, marker));
	return ours.length === 1 && isDeepStrictEqual(ours[0], hook);
}

export function namedToolHookIsCurrent(
	file: string,
	group: string,
	event: string,
	matcher: string,
	marker: string,
	hook: CommandHook,
) {
	const groups = getPath(readJsonc(file, true), [group, event]);
	if (!Array.isArray(groups)) return false;
	const ours = groups.flatMap((g) => {
		const list = getPath(g, ["hooks"]);
		return Array.isArray(list)
			? list
					.filter((h) => matchCommand(h, marker, true))
					.map((h) => ({ h, matcher: getPath(g, ["matcher"]) }))
			: [];
	});
	return (
		ours.length === 1 &&
		ours[0]!.matcher === matcher &&
		isDeepStrictEqual(ours[0]!.h, hook)
	);
}

export function updateNamedToolHook(
	file: string,
	group: string,
	event: string,
	matcher: string,
	marker: string,
	hook?: CommandHook,
) {
	const { entry, existing, path } = validateHookSection(
		file,
		group,
		event,
		"group",
	);
	const groups: unknown[] = existing ? [...existing] : [];
	let changed = false;
	for (let gi = groups.length - 1; gi >= 0; gi--) {
		const g = groups[gi];
		if (!isRecord(g) || !Array.isArray(g.hooks)) continue;
		const filtered = g.hooks.filter((h) => !matchCommand(h, marker, true));
		if (filtered.length === g.hooks.length) continue;
		changed = true;
		if (filtered.length) groups[gi] = { ...g, hooks: filtered };
		else groups.splice(gi, 1);
	}
	if (hook) {
		const idx = groups.findIndex((g) => isRecord(g) && g.matcher === matcher);
		if (idx >= 0) {
			const target = groups[idx] as Record<string, unknown>;
			groups[idx] = {
				...target,
				hooks: [...(Array.isArray(target.hooks) ? target.hooks : []), hook],
			};
		} else groups.push({ matcher, hooks: [hook] });
		changed = true;
	}
	if (!changed || JSON.stringify(existing ?? []) === JSON.stringify(groups))
		return;
	if (groups.length) {
		editJson(file, path, groups);
		return;
	}
	const otherEvents = entry
		? Object.keys(entry).filter((k) => k !== event)
		: [];
	editJson(file, otherEvents.length ? path : [group], undefined);
}

export function undoAction(undo: Undo) {
	switch (undo.type) {
		case "json":
			editJson(undo.file, undo.path, undefined);
			return;
		case "json-array-items": {
			const current = getPath(readJsonc(undo.file, true), undo.path);
			if (!Array.isArray(current)) return;
			const drop = new Set(undo.items);
			const rest = current.filter(
				(item) => typeof item !== "string" || !drop.has(item),
			);
			if (rest.length !== current.length)
				editJson(undo.file, undo.path, rest.length ? rest : undefined);
			return;
		}
		case "cli": {
			const env = { ...process.env };
			for (const key of profileKeys[undo.cmd as keyof typeof profileKeys] ?? [])
				delete env[key];
			for (const [key, value] of Object.entries(undo.profile ?? {})) {
				if (value === null) delete env[key];
				else env[key] = value;
			}
			tryCli(undo.cmd, undo.args, env);
			return;
		}
		case "owned-text":
			if (fileMatches(undo.path, [undo.content, ...(undo.previous ?? [])]))
				rmSync(undo.path);
			return;
		case "dir":
			rmSync(undo.path, { recursive: true, force: true });
			return;
		case "hook":
			if (undo.group && undo.matcher !== undefined)
				updateNamedToolHook(
					undo.file,
					undo.group,
					undo.event,
					undo.matcher,
					undo.marker,
				);
			else if (undo.group)
				updateNamedHook(undo.file, undo.group, undo.event, undo.marker);
			else removeHook(undo.file, undo.event, undo.marker);
			return;
		case "shim":
			removeShim(undo.path);
			return;
		case "toml-section":
			removeTomlSection(undo.file, undo.section);
			return;
	}
}
