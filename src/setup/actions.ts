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
import { homedir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { isDeepStrictEqual } from "node:util";
import { editJson, getPath, readJsonc, tryCli } from "./files.ts";
import { dirFingerprint } from "./fingerprint.ts";
import { removeShim } from "./shim.ts";

/** What setup knows when it plans: where the stable copy lives and which node runs it. */
export interface SetupContext {
	node: string;
	installDir: string;
	cli: string;
	/** The installed `skills/` folder: each folder in it is one skill. */
	skillsRoot: string;
	/**
	 * The `skills/` folder this run installs from, for read-only checks before
	 * the build is copied (`skillsRoot` then still holds the previous build).
	 */
	skillsOrigin?: string;
	/** The skills to install (folders of the build being installed). */
	skills: string[];
	mcp: boolean;
	skillsDir: string | null;
}

/** A recorded change, enough to undo it later. */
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
	/** Hook entries under `hooks.<event>` whose command contains `marker`. */
	| {
			type: "hook";
			file: string;
			event: string;
			marker: string;
			group?: string;
			matcher?: string;
	  }
	/** The `pulsar` command on PATH; removed only if setup wrote it. */
	| { type: "shim"; path: string };

const profileKeys = {
	claude: ["CLAUDE_CONFIG_DIR"],
	codex: ["CODEX_HOME"],
	omp: ["OMP_PROFILE", "PI_PROFILE", "PI_CONFIG_DIR", "PI_CODING_AGENT_DIR"],
	pi: ["PI_CODING_AGENT_DIR"],
} as const;

/** Restore the CLI profile that setup changed even when uninstall runs in a different shell. */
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

/** What an action adds, for the one-line-per-agent plan ("MCP server · 9 hooks · 2 skills"). */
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
	/**
	 * Read-only: true when `apply` would change nothing, so setup can skip it
	 * (no rewrite, no backup). Absent: setup can't tell, and always applies.
	 */
	check?: () => boolean;
}

/** An action's `check`, where a throw (a malformed file) means "needs applying". */
export function isCurrent(action: Action): boolean {
	try {
		return action.check?.() ?? false;
	} catch {
		return false;
	}
}

const home = homedir();

/** The stdio command that runs pulsar's MCP server from the stable copy. */
export const mcpCommand = (ctx: SetupContext) => ({
	command: ctx.node,
	args: [ctx.cli, "mcp"],
});

/** Sets one key in a JSON/JSONC config file. */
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
		describe: `set ${path.join(".")} in ${file.replace(home, "~")}`,
		apply: () => editJson(file, path, value),
		undo: { type: "json", file, path },
		check: () => isDeepStrictEqual(getPath(readJsonc(file, true), path), value),
	};
}

/** Merges string entries into a JSON/JSONC array while keeping existing items. */
export function jsonArrayItemsAction(
	client: string,
	file: string,
	path: string[],
	items: string[],
	describe = `add ${items.join(", ")} to ${path.join(".")} in ${file.replace(home, "~")}`,
): Action {
	return {
		client,
		kind: "setting",
		describe,
		apply: () => {
			const current = getPath(readJsonc(file, true), path);
			if (
				current !== undefined &&
				(!Array.isArray(current) ||
					current.some((item) => typeof item !== "string"))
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
			return (
				Array.isArray(current) && items.every((item) => current.includes(item))
			);
		},
	};
}

/** Installs a text file while preserving any different file at the same path. */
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
				if (previous.includes(current)) {
					writeFileSync(path, content);
					return;
				}
				throw new Error(`Preserved existing file at ${path}`);
			}
		},
		undo: {
			type: "owned-text",
			path,
			content,
			...(previous.length ? { previous: [...previous] } : {}),
		},
		check: () =>
			existsSync(path) &&
			lstatSync(path).isFile() &&
			readFileSync(path, "utf8") === content,
	};
}

/** The skills Pulsar ships (`pulsar`, `pulsar-handoff`): folders with a SKILL.md. */
export function skillNames(root: string): string[] {
	try {
		const names = readdirSync(root).filter((name) =>
			existsSync(join(root, name, "SKILL.md")),
		);
		if (names.length) return names.sort();
	} catch {}
	return ["pulsar"];
}

/** Installs one shipped skill (replacing an older copy) into `dir/<name>`. */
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
		describe: `install skill to ${dest.replace(home, "~")}`,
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

/**
 * Read-only: pi lists `installDir` in `<agentDir>/settings.json` packages
 * (paths relative to agentDir) and no other copy from the same install root,
 * so `pi install` would change nothing.
 */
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

/**
 * Read-only: omp's plugin folder links `pulsar` to `installDir` and the lock
 * has it enabled, so `omp install` would change nothing.
 */
export function ompPluginIsCurrent(pluginsDir: string, installDir: string) {
	const link = readlinkSync(join(pluginsDir, "node_modules", "pulsar"));
	const lock = readJsonc(join(pluginsDir, "omp-plugins.lock.json"), true);
	return (
		resolve(pluginsDir, "node_modules", link) === installDir &&
		getPath(lock, ["plugins", "pulsar", "enabled"]) === true
	);
}

/** True when `dest` holds the same skill files as `source`. */
export function skillIsCurrent(dest: string, source: string): boolean {
	return (
		existsSync(dest) &&
		lstatSync(dest).isDirectory() &&
		dirFingerprint(dest) === dirFingerprint(source)
	);
}

/** Installs the skills into a harness's skills folder, unless `--skills-dir` picked a shared one. */
export function skillFor(
	client: string,
	defaultDir: string,
	ctx: SetupContext,
): Action[] {
	if (ctx.skillsDir) return [];
	return ctx.skills.map((name) => skillAction(client, defaultDir, name, ctx));
}

type HookGroup = { matcher?: string; hooks?: { command?: string }[] };

/** The hook groups under `hooks.<event>`, without those whose command has `marker`. */
function otherHooks(file: string, event: string, marker: string): HookGroup[] {
	const list = getPath(readJsonc(file), ["hooks", event]);
	return (Array.isArray(list) ? (list as HookGroup[]) : []).filter(
		(g) => !g?.hooks?.some((h) => h?.command?.includes(marker)),
	);
}

/**
 * Adds one command hook to a Claude-style settings file (`hooks.<event>`),
 * replacing an older copy of the same hook and keeping every other hook.
 * Idempotent.
 */
export function addHook(
	file: string,
	event: string,
	marker: string,
	group: HookGroup & Record<string, unknown>,
) {
	editJson(file, ["hooks", event], [...otherHooks(file, event, marker), group]);
}

/**
 * Read-only: true when `hooks.<event>` holds exactly one group with `marker`
 * and it equals `group`, so `addHook` has nothing to fix.
 */
export function hookIsCurrent(
	file: string,
	event: string,
	marker: string,
	group: HookGroup & Record<string, unknown>,
): boolean {
	const list = getPath(readJsonc(file, true), ["hooks", event]);
	if (!Array.isArray(list)) return false;
	const ours = (list as HookGroup[]).filter((g) =>
		g?.hooks?.some((h) => h?.command?.includes(marker)),
	);
	return ours.length === 1 && isDeepStrictEqual(ours[0], group);
}

/** Removes the hook `addHook` added; drops `hooks.<event>` when nothing else is left. */
export function removeHook(file: string, event: string, marker: string) {
	const rest = otherHooks(file, event, marker);
	const list = getPath(readJsonc(file), ["hooks", event]);
	if (!Array.isArray(list) || list.length === rest.length) return;
	editJson(file, ["hooks", event], rest.length ? rest : undefined);
}

/** Edits one flat handler array in a named hooks.json group. */
export function updateNamedHook(
	file: string,
	group: string,
	event: string,
	marker: string,
	hook?: { type: "command"; command: string; timeout: number },
) {
	const settings = readJsonc(file, true);
	const record = (value: unknown) =>
		value !== null && typeof value === "object" && !Array.isArray(value);
	if (settings !== undefined && !record(settings))
		throw new Error(`Expected an object in ${file}`);
	const entry = getPath(settings, [group]);
	if (entry !== undefined && !record(entry))
		throw new Error(`Expected an object for ${group} in ${file}`);
	const path = [group, event];
	const existing = getPath(settings, path);
	if (existing !== undefined && !Array.isArray(existing))
		throw new Error(`Expected a handler list for ${group}.${event} in ${file}`);
	const handlers: unknown[] = existing ?? [];
	const installed: number[] = [];
	for (const [index, handler] of handlers.entries()) {
		const command = getPath(handler, ["command"]);
		if (typeof command === "string" && command.trimEnd().endsWith(marker))
			installed.push(index);
	}
	if (hook) {
		const primary = installed.shift();
		if (primary === undefined) {
			if (existing) editJson(file, [...path, -1], hook);
			else editJson(file, path, [hook]);
		} else if (JSON.stringify(handlers[primary]) !== JSON.stringify(hook)) {
			editJson(file, [...path, primary], hook);
		}
	}
	for (const index of installed.reverse())
		editJson(file, [...path, index], undefined);
}

type CommandHook = { type: "command"; command: string; timeout: number };

const endsWithMarker = (handler: unknown, marker: string) => {
	const command = getPath(handler, ["command"]);
	return typeof command === "string" && command.trimEnd().endsWith(marker);
};

const hasHookMarker = (handler: unknown, marker: string) => {
	const command = getPath(handler, ["command"]);
	if (typeof command !== "string") return false;
	const trimmed = command.trimEnd();
	return trimmed.endsWith(marker) || trimmed.includes(`${marker} `);
};

/**
 * Read-only: true when `<group>.<event>` holds exactly one handler with
 * `marker` and it equals `hook`, so `updateNamedHook` has nothing to fix.
 */
export function namedHookIsCurrent(
	file: string,
	group: string,
	event: string,
	marker: string,
	hook: CommandHook,
): boolean {
	const list = getPath(readJsonc(file, true), [group, event]);
	if (!Array.isArray(list)) return false;
	const ours = list.filter((h) => endsWithMarker(h, marker));
	return ours.length === 1 && isDeepStrictEqual(ours[0], hook);
}

/**
 * Read-only: true when exactly one handler with `marker` sits in
 * `<group>.<event>`, in the group for `matcher`, and equals `hook`.
 */
export function namedToolHookIsCurrent(
	file: string,
	group: string,
	event: string,
	matcher: string,
	marker: string,
	hook: CommandHook,
): boolean {
	const groups = getPath(readJsonc(file, true), [group, event]);
	if (!Array.isArray(groups)) return false;
	const ours = groups.flatMap((g) => {
		const list = getPath(g, ["hooks"]);
		return Array.isArray(list)
			? list
					.filter((h) => hasHookMarker(h, marker))
					.map((h) => ({ h, matcher: getPath(g, ["matcher"]) }))
			: [];
	});
	return (
		ours.length === 1 &&
		ours[0]!.matcher === matcher &&
		isDeepStrictEqual(ours[0]!.h, hook)
	);
}

/** Edits one matcher-grouped handler array (e.g. `PreToolUse`) in a named hooks.json group. */
export function updateNamedToolHook(
	file: string,
	group: string,
	event: string,
	matcher: string,
	marker: string,
	hook?: { type: "command"; command: string; timeout: number },
) {
	const settings = readJsonc(file, true);
	const record = (value: unknown) =>
		value !== null && typeof value === "object" && !Array.isArray(value);
	if (settings !== undefined && !record(settings))
		throw new Error(`Expected an object in ${file}`);
	const entry = getPath(settings, [group]);
	if (entry !== undefined && !record(entry))
		throw new Error(`Expected an object for ${group} in ${file}`);
	const path = [group, event];
	const existing = getPath(settings, path);
	if (existing !== undefined && !Array.isArray(existing))
		throw new Error(`Expected a group list for ${group}.${event} in ${file}`);
	const groups: unknown[] = existing ? [...existing] : [];
	let changed = false;
	const matchesMarker = (handler: unknown) => hasHookMarker(handler, marker);
	for (let gi = groups.length - 1; gi >= 0; gi--) {
		const g = groups[gi];
		if (!record(g)) continue;
		const list = (g as { hooks?: unknown }).hooks;
		if (!Array.isArray(list)) continue;
		const filtered = list.filter((h) => !matchesMarker(h));
		if (filtered.length === list.length) continue;
		changed = true;
		if (filtered.length)
			groups[gi] = { ...(g as Record<string, unknown>), hooks: filtered };
		else groups.splice(gi, 1);
	}
	if (hook) {
		const targetIdx = groups.findIndex(
			(g) => record(g) && (g as { matcher?: unknown }).matcher === matcher,
		);
		if (targetIdx >= 0) {
			const target = groups[targetIdx] as Record<string, unknown>;
			const list = Array.isArray(target.hooks) ? [...target.hooks] : [];
			list.push(hook);
			groups[targetIdx] = { ...target, hooks: list };
		} else {
			groups.push({ matcher, hooks: [hook] });
		}
		changed = true;
	}
	if (!changed) return;
	// Avoid writing if the serialized event list matches the original (e.g. idempotent setup).
	if (JSON.stringify(existing ?? []) === JSON.stringify(groups)) return;
	if (groups.length) {
		editJson(file, path, groups);
		return;
	}
	const otherEvents = entry
		? Object.keys(entry as Record<string, unknown>).filter((k) => k !== event)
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
			if (rest.length === current.length) return;
			editJson(undo.file, undo.path, rest.length ? rest : undefined);
			return;
		}
		case "cli": {
			const env = { ...process.env };
			// Older setup records used default locations and stored no profile.
			const defaults = profileKeys[undo.cmd as keyof typeof profileKeys] ?? [];
			for (const key of defaults) delete env[key];
			for (const [key, value] of Object.entries(undo.profile ?? {})) {
				if (value === null) delete env[key];
				else env[key] = value;
			}
			tryCli(undo.cmd, undo.args, env);
			return;
		}
		case "owned-text":
			if (
				existsSync(undo.path) &&
				lstatSync(undo.path).isFile() &&
				[undo.content, ...(undo.previous ?? [])].includes(
					readFileSync(undo.path, "utf8"),
				)
			)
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
	}
}
