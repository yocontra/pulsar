import type {
	AvailableCommand,
	SessionConfigOption,
	SessionConfigSelectOption,
} from "@agentclientprotocol/sdk";
import { validAcpModeId } from "./acp-controls.ts";
import type { KimiKapClient } from "./kimi-kap-client.ts";
import { kimiKapTasks, kimiKapUsage } from "./kimi-kap-reports.ts";
import { KIMI_SESSION } from "./kimi-state.ts";

const MODES = [
	{ value: "default", name: "Default", description: "Manual approvals." },
	{ value: "plan", name: "Plan", description: "Read-only planning." },
	{
		value: "auto",
		name: "Auto",
		description: "Auto-approve routine operations.",
	},
	{ value: "yolo", name: "YOLO", description: "Auto-approve all operations." },
] as const;

const REPORTS: AvailableCommand[] = [
	{
		name: "usage",
		description: "Show tokens reported for this agent’s saved turns.",
	},
	{ name: "tasks", description: "Show the saved children of this agent." },
];

const COMMANDS: AvailableCommand[] = [
	...REPORTS,
	{ name: "compact", description: "Compact the current session." },
	{ name: "status", description: "Show session activity, model and mode." },
	{ name: "mcp", description: "List configured MCP servers." },
	{ name: "help", description: "List available commands and skills." },
];

const SKILL = /^[A-Za-z0-9][A-Za-z0-9:_.-]{0,120}$/;
const MAX_CATALOG = 2048;
type Read = Pick<KimiKapClient, "request">;
type Profile = {
	model?: unknown;
	thinking?: unknown;
	permission_mode?: unknown;
	plan_mode?: unknown;
	status?: unknown;
	compacting?: unknown;
};
type Model = {
	model?: unknown;
	display_name?: unknown;
	support_efforts?: unknown;
};
type Skill = {
	name?: unknown;
	description?: unknown;
	source?: unknown;
	scopes?: unknown;
};
type ModelRow = { id: string; label: string; efforts: string[] };
type SkillRow = { command: AvailableCommand; name: string };

export type KimiKapCommand =
	| { kind: "output"; text: string }
	| { kind: "skill"; skill: { name: string; args?: string } };

function rootPath(rootId: string) {
	if (!KIMI_SESSION.test(rootId)) throw new Error("Invalid Kimi session ID");
	return `/api/v1/sessions/${rootId}`;
}

function mode(agent: Profile) {
	if (agent.plan_mode === true) return "plan";
	if (agent.plan_mode !== false) return undefined;
	const permission = agent.permission_mode;
	if (permission === "manual") return "default";
	if (permission === "auto" || permission === "yolo") return permission;
}

function title(id: string) {
	return id[0]?.toUpperCase() + id.slice(1);
}

function validChoice(id: unknown): id is string {
	return validAcpModeId(id) && id.trim() === id && !/\s/.test(id);
}

function clean(value: unknown, max: number): string {
	return typeof value === "string"
		? value
				.replace(/[\p{Cc}\p{Cf}]/gu, " ")
				.trim()
				.slice(0, max)
		: "";
}

function asConfig(
	id: "mode" | "model" | "thinking" | "permission_mode",
	name: string,
	current: unknown,
	options: readonly SessionConfigSelectOption[],
): SessionConfigOption[] {
	return validChoice(current) &&
		options.some((option) => option.value === current)
		? [
				{
					type: "select",
					id,
					name,
					category:
						id === "thinking"
							? "thought_level"
							: id === "permission_mode"
								? "_permission_mode"
								: id,
					currentValue: current,
					options: [...options],
				},
			]
		: [];
}

function options(profile: Profile, models: ModelRow[]): SessionConfigOption[] {
	const efforts = models.find((row) => row.id === profile.model)?.efforts ?? [];
	return [
		...asConfig("mode", "Mode", mode(profile), MODES),
		...(profile.plan_mode === true
			? asConfig("permission_mode", "Permissions", profile.permission_mode, [
					{ value: "manual", name: "Manual" },
					...MODES.slice(2),
				])
			: []),
		...asConfig(
			"model",
			"Model",
			profile.model,
			models.map((m) => ({ value: m.id, name: m.label })),
		),
		...asConfig(
			"thinking",
			"Thinking",
			profile.thinking,
			efforts.map((e) => ({ value: e, name: `Thinking ${title(e)}` })),
		),
	];
}

export class KimiKapControls {
	private readonly client: Read;

	constructor(client: Read) {
		this.client = client;
	}

	private async profile(
		path: string,
		config?: Record<string, string | boolean>,
	) {
		const result = await this.client.request<{
			session?: { id?: string };
			agent?: Profile;
		}>("POST", `${path}/profile`, config ? { agent_config: config } : {});
		if (
			!result.agent ||
			result.session?.id !== path.slice(path.lastIndexOf("/") + 1)
		)
			throw new Error("Kimi did not confirm the exact session profile");
		return result.agent;
	}

	private async models(): Promise<ModelRow[]> {
		const reply = await this.client.request<{ items?: Model[] }>(
			"GET",
			"/api/v1/models",
		);
		const result = new Map<string, ModelRow>();
		const ambiguous = new Set<string>();
		for (const model of reply.items?.slice(0, MAX_CATALOG) ?? []) {
			const id = model.model;
			if (!validChoice(id)) continue;
			if (result.has(id)) {
				ambiguous.add(id);
				continue;
			}
			const display = clean(model.display_name, 100);
			result.set(id, {
				id,
				label: display && display !== id ? `${id} (${display})` : id,
				efforts: Array.isArray(model.support_efforts)
					? [...new Set(model.support_efforts.filter(validChoice))].slice(0, 25)
					: [],
			});
		}
		return [...result.values()].filter(({ id }) => !ambiguous.has(id));
	}

	private async skills(path: string): Promise<SkillRow[]> {
		const reply = await this.client.request<{ skills?: Skill[] }>(
			"GET",
			`${path}/skills`,
		);
		const named = new Map<string, SkillRow>();
		for (const row of reply.skills?.slice(0, MAX_CATALOG) ?? []) {
			const name = row.name;
			if (typeof name !== "string" || !SKILL.test(name)) continue;
			if (
				Array.isArray(row.scopes) &&
				row.scopes.length &&
				!row.scopes.includes("web")
			)
				continue;
			const command = {
				name: `skill:${name}`,
				description: clean(row.description, 300) || `Run ${name}.`,
				input: { hint: "[arguments]" },
			};
			if (!named.has(name)) named.set(name, { name, command });
		}
		return [...named.values()];
	}

	async catalog(rootId: string, agentId: string) {
		const path = rootPath(rootId);
		if (agentId !== "main")
			return { configOptions: [], availableCommands: REPORTS };
		const [profile, models, skills] = await Promise.all([
			this.profile(path),
			this.models().catch(() => []),
			this.skills(path).catch(() => []),
		]);
		return {
			configOptions: options(profile, models),
			availableCommands: [...COMMANDS, ...skills.map(({ command }) => command)],
		};
	}

	async set(rootId: string, agentId: string, configId: string, value: string) {
		const path = rootPath(rootId);
		if (agentId !== "main")
			throw new Error("Kimi child settings are unavailable");
		if (configId === "permission_mode")
			throw new Error("Use mode to change Kimi permissions.");
		const [profile, models] = await Promise.all([
			this.profile(path),
			this.models().catch((error) => {
				if (configId !== "mode") throw error;
				return [];
			}),
		]);
		if (profile.status !== "idle" || profile.compacting !== false)
			throw new Error("Wait until the Kimi session is idle");
		const choice = options(profile, models).find(
			(option) => option.id === configId,
		);
		if (
			choice?.type !== "select" ||
			!choice.options.some((o) => "value" in o && o.value === value)
		)
			throw new Error("Kimi did not advertise this configuration choice");
		const patch: Record<string, string | boolean> =
			configId === "model"
				? { model: value }
				: configId === "thinking"
					? { thinking: value }
					: value === "plan"
						? { plan_mode: true }
						: {
								plan_mode: false,
								permission_mode: value === "default" ? "manual" : value,
							};
		const state = options(await this.profile(path, patch), models);
		if (
			!state.some(
				(option) =>
					option.type === "select" &&
					option.id === configId &&
					option.currentValue === value,
			)
		)
			throw new Error("Kimi did not confirm the selected value");
		return { configOptions: state };
	}

	async command(
		rootId: string,
		agentId: string,
		text: string,
	): Promise<KimiKapCommand | null> {
		const m = /^\/([a-z0-9][a-z0-9:_.-]{0,127})(?:\s+([\s\S]*))?$/i.exec(
			text.trim(),
		);
		if (!m?.[1]) return null;
		const [, name, args] = m;
		const path = rootPath(rootId);
		if (name === "usage" || name === "tasks") {
			if (args) throw new Error(`Use /${name} without arguments`);
			const report = name === "usage" ? kimiKapUsage : kimiKapTasks;
			return {
				kind: "output",
				text: await report(this.client, rootId, agentId),
			};
		}
		if (agentId !== "main") {
			if (
				name.startsWith("skill:") ||
				name === "model" ||
				name === "effort" ||
				COMMANDS.some((command) => command.name === name)
			)
				throw new Error("Kimi does not advertise these commands for children");
			return null;
		}
		if (name === "model" || name === "effort") {
			const id = name === "model" ? "model" : "thinking";
			const { configOptions } = args
				? await this.set(rootId, agentId, id, args)
				: await this.catalog(rootId, agentId);
			const choice = configOptions.find((row) => row.id === id);
			if (choice?.type !== "select")
				throw new Error(`Kimi did not advertise /${name} choices`);
			const values = choice.options.flatMap((option) =>
				"value" in option ? [option.value] : [],
			);
			return {
				kind: "output",
				text: `Current: ${choice.currentValue}\nAvailable: ${values.join(", ")}`,
			};
		}
		switch (name) {
			case "status": {
				if (args) throw new Error("Use /status without arguments");
				const profile = await this.profile(path);
				return {
					kind: "output",
					text: [
						`Status: ${clean(profile.status, 60) || "Unavailable"}`,
						`Model: ${clean(profile.model, 128) || "Unavailable"}`,
						`Mode: ${mode(profile) ?? "Unavailable"}`,
						`Reasoning effort: ${clean(profile.thinking, 128) || "Unavailable"}`,
					].join("\n"),
				};
			}
			case "help": {
				if (args) throw new Error("Use /help without arguments");
				const catalog = await this.catalog(rootId, agentId);
				return {
					kind: "output",
					text: [
						...catalog.availableCommands.map(
							(entry) => `/${entry.name} — ${entry.description}`,
						),
						...(catalog.configOptions.some((option) => option.id === "model")
							? ["/model <model>"]
							: []),
						...(catalog.configOptions.some((option) => option.id === "thinking")
							? ["/effort <effort>"]
							: []),
					]
						.join("\n")
						.slice(0, 16384),
				};
			}
			case "mcp": {
				if (args) throw new Error("Use /mcp without arguments");
				const reply = await this.client.request<unknown[]>(
					"GET",
					"/api/v1/mcp/servers",
				);
				const names = (Array.isArray(reply) ? reply : [])
					.slice(0, 100)
					.flatMap((value) => {
						if (!value || typeof value !== "object") return [];
						const server = value as Record<string, unknown>;
						return clean(server.name ?? server.id, 128) || [];
					});
				return {
					kind: "output",
					text: names.length ? names.join("\n") : "No MCP servers.",
				};
			}
			case "compact": {
				if (args) throw new Error("Use /compact without arguments");
				const profile = await this.profile(path);
				if (profile.status !== "idle" || profile.compacting !== false)
					throw new Error("Wait until the Kimi session is idle");
				await this.client.request("POST", `${path}:compact`, {});
				return {
					kind: "output",
					text: "Kimi accepted the request to compact this session.",
				};
			}
		}
		const key = name.startsWith("skill:") ? name.slice(6) : name;
		const catalog =
			key !== name
				? await this.skills(path)
				: await this.skills(path).catch(() => []);
		const skill = catalog.find((row) => row.name === key);
		if (skill)
			return {
				kind: "skill",
				skill: { name: skill.name, ...(args && { args }) },
			};
		if (key !== name)
			throw new Error("Kimi did not advertise this skill for the session");
		return null;
	}
}
