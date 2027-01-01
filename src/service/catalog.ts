import { homedir } from "node:os";
import { basename, join, relative, sep } from "node:path";
import { exec } from "../exec.ts";
import { antigravityCommands } from "../harnesses/antigravity-commands.ts";
import { builtinsFor } from "../harnesses/builtins.ts";
import {
	entries,
	frontmatter,
	oneLine,
	projectDirs,
	readJson,
	readText,
	skillFilesIn,
} from "../harnesses/catalog-files.ts";
import type { ApiResult } from "../harnesses/opencode-api.ts";
import type { CommandEntry, CommandSource } from "../http/wire.ts";
import { which } from "../setup-kit/files.ts";
import type { Agent } from "../types.ts";

export { frontmatter } from "../harnesses/catalog-files.ts";

import { defined } from "./util.ts";

const CACHE_MS = 30_000;
const VERSION_MS = 10 * 60_000;

export interface CatalogPorts {
	home: () => string;
	opencode: (
		method: "GET" | "POST",
		path: string,
		body?: unknown,
	) => Promise<ApiResult>;
	extension: (agent: Agent) => Promise<Record<string, unknown> | null>;
	version: (harness: string) => Promise<string | null>;
	now: () => number;
}

const realPorts = (): Omit<CatalogPorts, "opencode" | "extension"> => {
	const versions = new Map<string, { at: number; v: Promise<string | null> }>();
	return {
		home: homedir,
		now: Date.now,
		version(harness) {
			const hit = versions.get(harness);
			if (hit && Date.now() - hit.at < VERSION_MS) return hit.v;
			const bin = which(harness === "antigravity" ? "agy" : harness);
			const v = bin
				? exec(bin, ["--version"], {
						timeoutMs: 4000,
						lane: "background",
					}).then((r) =>
						r.ok
							? (/\d+\.\d+(?:\.\d+)?/.exec(r.stdout || r.stderr || "")?.[0] ??
								null)
							: null,
					)
				: Promise.resolve(null);
			versions.set(harness, { at: Date.now(), v });
			return v;
		},
	};
};

type OpenCodeAction = { kind: "command" } | { kind: "skill"; id: string };

export interface Listed {
	extensionCatalogAvailable?: boolean;
	extensionBuiltins?: Set<string>;
	claudeUserOnly?: Set<string>;
	openCodeActions?: Map<string, OpenCodeAction>;
	commands: CommandEntry[];
	stale: boolean;
}

export async function skillsIn(
	...args: Parameters<typeof skillFilesIn>
): Promise<CommandEntry[]> {
	return (await skillFilesIn(...args)).map(({ path: _, ...entry }) => entry);
}

export async function commandsIn(
	dir: string,
	source: CommandSource,
	opts: { prefix?: string; plugin?: string } = {},
): Promise<CommandEntry[]> {
	const out: CommandEntry[] = [];
	const add = async (file: string) => {
		const text = await readText(file);
		if (text === null) return;
		const fm = frontmatter(text);
		const body = text.replace(/^---[\s\S]*?\n---\s*/, "");
		out.push({
			name: `${opts.prefix ?? ""}${basename(file, ".md")}`,
			description: oneLine(
				fm.description || body.split("\n").find((l) => l.trim()),
			),
			source,
			...defined({
				args: fm["argument-hint"] ? oneLine(fm["argument-hint"]) : undefined,
				plugin: opts.plugin,
			}),
		});
	};
	for (const entry of await entries(dir)) {
		const path = join(dir, entry.name);
		if (entry.name.endsWith(".md") && !entry.isDirectory()) await add(path);
		else if (entry.isDirectory() || entry.isSymbolicLink())
			for (const sub of await entries(path))
				if (sub.name.endsWith(".md") && !sub.isDirectory())
					await add(join(path, sub.name));
	}
	return out;
}

async function claudePlugins(
	home: string,
	cwd: string | null,
	enabledPlugins: Record<string, unknown>,
): Promise<Array<{ name: string; path: string }>> {
	const enabled = Object.entries(enabledPlugins)
		.filter(([, on]) => on === true)
		.map(([k]) => k);
	const installed = (await readJson(
		join(home, ".claude", "plugins", "installed_plugins.json"),
	)) as {
		plugins?: Record<
			string,
			Array<{ scope?: string; projectPath?: string; installPath?: string }>
		>;
	} | null;
	const out: Array<{ name: string; path: string }> = [];
	for (const key of enabled) {
		const raw = installed?.plugins?.[key];
		if (!Array.isArray(raw)) continue;
		const installs = raw.filter(
			(item) => typeof item?.installPath === "string",
		);
		const pick =
			installs.find(
				(i) =>
					i.scope === "project" &&
					cwd &&
					i.projectPath &&
					(cwd === i.projectPath || cwd.startsWith(i.projectPath + sep)),
			) ??
			installs.find((i) => i.scope === "user") ??
			installs.find((i) => !i.projectPath);
		if (pick?.installPath)
			out.push({ name: key.split("@")[0]!, path: pick.installPath });
	}
	return out;
}

function unique(list: CommandEntry[]): CommandEntry[] {
	const seen = new Set<string>();
	return list.filter((c) => {
		if (seen.has(c.name)) return false;
		seen.add(c.name);
		return true;
	});
}

export class Catalogs {
	private readonly ports: CatalogPorts;
	private cache = new Map<string, { at: number; listed: Promise<Listed> }>();

	constructor(
		ports: Partial<CatalogPorts> & Pick<CatalogPorts, "opencode" | "extension">,
	) {
		this.ports = { ...realPorts(), ...ports };
	}

	async antigravitySkills(agent: Agent) {
		const entries = await antigravityCommands(agent.cwd, this.ports.home());
		const reserved = new Set(
			builtinsFor("antigravity", null)?.commands.map((c) => c.name),
		);
		const names = new Set(entries.map((c) => c.name));
		return entries.map((entry) => {
			if (!reserved.has(entry.name)) return entry;
			let name = `skill:${entry.name}`;
			while (names.has(name)) name = `skill:${name}`;
			names.add(name);
			return { ...entry, name };
		});
	}

	async list(agent: Agent, fresh = false): Promise<Listed> {
		const nativeExtension = agent.harness === "pi" || agent.harness === "omp";
		if (agent.harness === "opencode") {
			if (agent.meta.subagentOf) {
				const native = await this.opencode(agent);
				return {
					commands: unique(native.entries),
					openCodeActions: native.actions,
					stale: false,
				};
			}
			return this.build(agent);
		}
		if (!nativeExtension) return this.cached(agent, fresh);
		if (agent.meta.subagentOf) {
			const live = await this.fromExtension(agent).catch(() => null);
			const commands = live?.entries ?? [];
			return {
				commands: unique(
					commands.filter(
						(c) =>
							agent.harness === "pi" ||
							(c.skill && !c.terminalOnly) ||
							c.argumentChoices?.length,
					),
				),
				stale: false,
				extensionCatalogAvailable: live !== null,
				extensionBuiltins: live?.nativeBuiltins,
			};
		}
		const base = await this.cached(agent, fresh);
		const live = await this.fromExtension(agent).catch(() => null);
		const liveEntries = live?.entries ?? [];
		return {
			...base,
			extensionCatalogAvailable: live !== null,
			extensionBuiltins: live?.nativeBuiltins,
			commands: unique([
				...liveEntries.filter((c) => c.source === "agent" || c.skill),
				...base.commands,
				...liveEntries,
			]),
		};
	}

	private cached(agent: Agent, fresh: boolean): Promise<Listed> {
		const key = `${agent.harness}\0${agent.cwd ?? ""}`;
		const hit = this.cache.get(key);
		if (!fresh && hit && this.ports.now() - hit.at < CACHE_MS)
			return hit.listed;
		if (this.cache.size > 200) this.cache.clear();
		const listed = this.build(agent).catch(() => ({
			commands: [],
			stale: false,
		}));
		this.cache.set(key, { at: this.ports.now(), listed });
		return listed;
	}

	private async build(agent: Agent): Promise<Listed> {
		const version = await this.ports.version(agent.harness).catch(() => null);
		const builtins = builtinsFor(agent.harness, version);
		const own: CommandEntry[] = (builtins?.commands ?? []).map((b) => ({
			name: b.name,
			description: b.description,
			source: "builtin",
			...defined({
				args: b.args || undefined,
				terminalOnly: b.terminalOnly || undefined,
				dialog: b.dialog || undefined,
			}),
		}));
		const home = this.ports.home();
		const native =
			agent.harness === "opencode" ? await this.opencode(agent) : null;
		const claudeUserOnly = new Set<string>();
		const extra =
			native?.entries ?? (await this.custom(agent, home, claudeUserOnly));
		return {
			commands: unique([...own, ...extra]),
			...defined({
				claudeUserOnly: agent.harness === "claude" ? claudeUserOnly : undefined,
				openCodeActions: native?.actions,
			}),
			stale: builtins?.stale ?? false,
		};
	}

	private async custom(
		agent: Agent,
		home: string,
		userOnlySkills: Set<string>,
	): Promise<CommandEntry[]> {
		if (agent.harness === "antigravity")
			return (await this.antigravitySkills(agent)).map(
				({ path: _, ...entry }) => entry,
			);
		const projects = agent.cwd ? await projectDirs(agent.cwd, home) : [];
		switch (agent.harness) {
			case "claude": {
				const out: CommandEntry[] = [];
				const roots: Array<[string, CommandSource]> = [
					...projects.map((p): [string, CommandSource] => [p, "project"]),
					[home, "user"],
				];
				for (const [root, src] of roots) {
					out.push(
						...(await commandsIn(join(root, ".claude", "commands"), src)),
						...(await skillsIn(join(root, ".claude", "skills"), src, {
							userOnlySkills,
						})),
					);
				}
				const settings = await Promise.all(
					[
						join(home, ".claude", "settings.json"),
						...projects
							.slice()
							.reverse()
							.flatMap((dir) => [
								join(dir, ".claude", "settings.json"),
								join(dir, ".claude", "settings.local.json"),
							]),
					].map(readJson),
				);
				const mergeSetting = (key: "enabledPlugins" | "skillOverrides") =>
					Object.assign(
						{},
						...settings.map(
							(v) => (v as Record<string, unknown> | null)?.[key],
						),
					);
				const enabledPlugins = mergeSetting("enabledPlugins");
				for (const plugin of await claudePlugins(
					home,
					agent.cwd,
					enabledPlugins,
				)) {
					const opts = {
						prefix: `${plugin.name}:`,
						plugin: plugin.name,
						userOnlySkills,
					};
					out.push(
						...(await commandsIn(
							join(plugin.path, "commands"),
							"plugin",
							opts,
						)),
						...(await skillsIn(join(plugin.path, "skills"), "plugin", opts)),
					);
				}
				const visibility = mergeSetting("skillOverrides");
				return out.filter((entry) => {
					if (!entry.skill || entry.plugin) return true;
					const state = visibility[entry.name];
					if (state === "user-invocable-only") userOnlySkills.add(entry.name);
					return state !== "off";
				});
			}
			case "codex": {
				const out = await commandsIn(join(home, ".codex", "prompts"), "user", {
					prefix: "prompts:",
				});
				for (const p of projects)
					out.push(
						...(await skillsIn(join(p, ".agents", "skills"), "project")),
					);
				out.push(...(await skillsIn(join(home, ".codex", "skills"), "user")));
				out.push(...(await skillsIn(join(home, ".agents", "skills"), "user")));
				return out;
			}
			default:
				return [];
		}
	}

	private async opencode(agent: Agent) {
		const dir = agent.cwd
			? `?location%5Bdirectory%5D=${encodeURIComponent(agent.cwd)}`
			: "";
		const [cmds, skills] = await Promise.all([
			this.ports.opencode("GET", `/api/command${dir}`),
			this.ports.opencode("GET", `/api/skill${dir}`),
		]);
		const sourceOf = (path: unknown): CommandSource =>
			typeof path === "string" &&
			agent.cwd &&
			!relative(agent.cwd, path).startsWith("..")
				? "project"
				: "user";
		const entries: CommandEntry[] = [];
		const actions = new Map<string, OpenCodeAction>();
		for (const c of listOf(cmds)) {
			if (typeof c.name !== "string") continue;
			actions.set(c.name, { kind: "command" });
			entries.push({
				name: c.name,
				description: oneLine(String(c.description ?? "")),
				source: sourceOf(c.path ?? c.source),
			});
		}
		for (const s of listOf(skills)) {
			if (typeof s.id !== "string" || typeof s.name !== "string") continue;
			const commandName = /^[A-Za-z0-9][A-Za-z0-9:_.-]{0,127}$/;
			let name =
				commandName.test(s.name) && !actions.has(s.name) ? s.name : s.id;
			if (actions.has(name)) name = `skill:${s.id}`;
			if (!commandName.test(name) || actions.has(name)) continue;
			actions.set(name, { kind: "skill", id: s.id });
			entries.push({
				name,
				description: oneLine(String(s.description ?? "")),
				source: sourceOf(s.path),
				skill: true,
			});
		}
		return { entries, actions };
	}

	private async fromExtension(
		agent: Agent,
	): Promise<{ entries: CommandEntry[]; nativeBuiltins: Set<string> } | null> {
		const r = await this.ports.extension(agent);
		if (!Array.isArray(r?.commands)) return null;
		const nativeBuiltins = new Set<string>();
		if (Array.isArray(r.nativeBuiltins)) {
			for (const name of r.nativeBuiltins) {
				if (
					typeof name === "string" &&
					/^[A-Za-z0-9][A-Za-z0-9:_.-]{0,127}$/.test(name)
				)
					nativeBuiltins.add(name);
			}
		}
		const list = r.commands as unknown[];
		const out: CommandEntry[] = [];
		for (const raw of list) {
			if (!raw || typeof raw !== "object") continue;
			const c = raw as {
				name?: unknown;
				description?: unknown;
				source?: unknown;
				path?: unknown;
				terminalOnly?: unknown;
				currentArgument?: unknown;
				argumentChoices?: unknown;
			};
			if (typeof c.name !== "string" || !/^[\w:.-]{1,128}$/.test(c.name))
				continue;
			if (
				c.source === "agent" &&
				(c.name === "model" || c.name === "effort") &&
				Array.isArray(c.argumentChoices)
			) {
				const argumentChoices = c.argumentChoices.filter(
					(v): v is { value: string; label: string } =>
						typeof v?.value === "string" && typeof v.label === "string",
				);
				if (argumentChoices.length)
					out.push({
						name: c.name,
						source: "agent",
						description: oneLine(
							typeof c.description === "string" ? c.description : "",
						),
						argumentChoices,
						...defined({
							currentArgument:
								typeof c.currentArgument === "string"
									? c.currentArgument
									: undefined,
						}),
					});
				continue;
			}
			const path = typeof c.path === "string" ? c.path : null;
			out.push({
				name: c.name,
				description: oneLine(
					typeof c.description === "string" ? c.description : "",
				),
				source:
					path && agent.cwd && !relative(agent.cwd, path).startsWith("..")
						? "project"
						: "user",
				...defined({
					skill: c.source === "skill" ? (true as const) : undefined,
					terminalOnly:
						c.source === "skill" && c.terminalOnly === true
							? (true as const)
							: undefined,
				}),
			});
		}
		return { entries: out, nativeBuiltins };
	}
}

function listOf(r: ApiResult): Array<Record<string, unknown>> {
	if (!r.ok) return [];
	const b = r.body as { data?: unknown } | unknown[] | null;
	const rows = Array.isArray(b)
		? b
		: Array.isArray((b as { data?: unknown })?.data)
			? (b as { data: unknown[] }).data
			: [];
	return rows.filter(
		(x): x is Record<string, unknown> => !!x && typeof x === "object",
	);
}
