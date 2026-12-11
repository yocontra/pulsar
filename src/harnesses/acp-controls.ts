import type {
	AvailableCommand,
	ClientContext,
	SessionConfigOption,
	SessionModeState,
	SessionUpdate,
} from "@agentclientprotocol/sdk";
import {
	boundedArgumentChoices,
	boundedCatalog,
	boundedCommands,
} from "../command-choices.ts";
import type { CommandEntry, ModeOption } from "../http/wire.ts";

const CALL_TIMEOUT_MS = 4000;

export const validAcpModeId = (id: unknown): id is string =>
	typeof id === "string" &&
	id.length <= 128 &&
	!!id.trim() &&
	!/\p{Cc}/u.test(id);

const modeOption = (
	id: string,
	label: string,
	hint?: string | null,
): ModeOption[] =>
	validAcpModeId(id)
		? [
				{
					id,
					label: label.slice(0, 120),
					...(hint ? { hint: hint.slice(0, 300) } : {}),
				},
			]
		: [];

export function acpCommandEntries(
	commands: AvailableCommand[],
): CommandEntry[] {
	return boundedCommands(
		commands.flatMap((c) =>
			/^[A-Za-z0-9][A-Za-z0-9:_.-]{0,127}$/.test(c.name)
				? [
						{
							name: c.name,
							source: "agent",
							...(c.name.startsWith("skill:") && { skill: true }),
							description: c.description.slice(0, 300),
							...(c.input && {
								args: c.input.hint.trim().slice(0, 160) || "<input>",
							}),
						},
					]
				: [],
		),
	);
}

const ACP_SELECTORS = {
	model: { category: "model", label: "model", args: "<model>" },
	effort: {
		category: "thought_level",
		label: "reasoning effort",
		args: "<level>",
	},
	collaboration: {
		category: "collaboration_mode",
		label: "collaboration mode",
		args: "<mode>",
	},
} as const;

export type AcpSelectorCommand = keyof typeof ACP_SELECTORS;
export const isAcpSelectorCommand = (
	name: string,
): name is AcpSelectorCommand => Object.hasOwn(ACP_SELECTORS, name);

type Category = "mode" | (typeof ACP_SELECTORS)[AcpSelectorCommand]["category"];
type Selection = { current: string; modes: ModeOption[]; configId?: string };

function selectOption(options: SessionConfigOption[], category: Category) {
	const opt = options.find(
		(item) => item.category === category && item.type === "select",
	);
	return opt?.type === "select" && validAcpModeId(opt.id) ? opt : null;
}

export function acpReportedModel(options: SessionConfigOption[]) {
	const current = selectOption(options, "model")?.currentValue;
	return validAcpModeId(current) ? current : null;
}

function configSelection(
	options: SessionConfigOption[],
	category: Category,
): Selection | null {
	const opt = selectOption(options, category);
	if (!opt) return null;
	const values = opt.options.flatMap((item) =>
		"options" in item ? item.options : [item],
	);
	return {
		configId: opt.id,
		current: opt.currentValue,
		modes: values.flatMap((item) =>
			modeOption(item.value, item.name, item.description),
		),
	};
}

export class AcpSessionControls {
	private configured: Selection | null = null;
	permissionPolicy: string | null = null;
	private legacy: Selection | null = null;
	private selectors: Record<AcpSelectorCommand, Selection | null> = {
		model: null,
		effort: null,
		collaboration: null,
	};
	commands: CommandEntry[] = [];
	model: string | null = null;

	get selection(): Selection | null {
		return this.configured ?? this.legacy ?? this.selectors.collaboration;
	}

	modeChoices(): ModeOption[] {
		const sel = this.selection;
		return sel
			? boundedCatalog(sel.modes, (item) => item.id === sel.current)
			: [];
	}

	install(response?: {
		modes?: SessionModeState | null;
		configOptions?: SessionConfigOption[] | null;
	}) {
		const { modes, configOptions } = response ?? {};
		if (modes)
			this.legacy = {
				current: modes.currentModeId,
				modes: modes.availableModes.flatMap((item) =>
					modeOption(item.id, item.name, item.description),
				),
			};
		if (configOptions) this.config(configOptions);
	}

	current(kind: AcpSelectorCommand): string | null {
		return this.selectors[kind]?.current ?? null;
	}

	hasChoice(command: AcpSelectorCommand, id: string): boolean {
		return (
			this.selectors[command]?.modes.some((item) => item.id === id) ?? false
		);
	}

	commandChoices(
		command: AcpSelectorCommand,
	): { value: string; label: string }[] {
		const sel = this.selectors[command];
		if (!sel) return [];
		return boundedArgumentChoices(
			sel.modes.flatMap(({ id, label }) =>
				id === id.trim() ? [{ value: id, label }] : [],
			),
			sel.current,
		);
	}

	catalog(): CommandEntry[] {
		const entries = new Map(this.commands.map((entry) => [entry.name, entry]));
		for (const name of Object.keys(ACP_SELECTORS).filter(
			isAcpSelectorCommand,
		)) {
			const argumentChoices = this.commandChoices(name);
			if (!argumentChoices.length) continue;
			const native = entries.get(name);
			const { label, args } = ACP_SELECTORS[name];
			const selected = argumentChoices.find(
				({ value }) => value === this.selectors[name]?.current,
			);
			const detail = native
				? `Choose the ${label}, or run /${name} alone for the provider command.`
				: `Choose the ${label}.`;
			entries.set(name, {
				...native,
				name,
				source: "agent",
				args,
				argumentChoices,
				...(selected && { currentArgument: selected.value }),
				description: selected
					? `${detail} Current: ${selected.label}.`
					: detail,
			});
		}
		return [...entries.values()];
	}

	private config(options: SessionConfigOption[]) {
		for (const [k, { category }] of Object.entries(ACP_SELECTORS) as [
			AcpSelectorCommand,
			(typeof ACP_SELECTORS)[AcpSelectorCommand],
		][])
			this.selectors[k] = configSelection(options, category);
		this.model = acpReportedModel(options);
		this.configured = configSelection(options, "mode");
		const permission = options.find(
			(item) =>
				item.type === "select" &&
				/^(permission[_-]?mode|approval[_-]?mode|permission[_-]?policy)$/i.test(
					item.id,
				),
		);
		this.permissionPolicy =
			permission?.type === "select" && validAcpModeId(permission.currentValue)
				? permission.currentValue
				: null;
		const {
			legacy,
			selectors: { effort },
		} = this;
		if (legacy?.modes.length && legacy.modes.length === effort?.modes.length) {
			const labels = new Map(effort.modes.map(({ id, label }) => [id, label]));
			if (legacy.modes.every(({ id, label }) => labels.get(id) === label))
				this.legacy = null;
		}
	}

	commandHelp(command: AcpSelectorCommand): string {
		const ids = this.commandChoices(command).map(({ value }) => value);
		return `Use /${command} <id>. Available: ${ids.slice(0, 8).join(", ")}${ids.length > 8 ? `, and ${ids.length - 8} more` : ""}`;
	}

	update(update: SessionUpdate): boolean {
		if (update.sessionUpdate === "available_commands_update") {
			this.commands = acpCommandEntries(update.availableCommands);
			return true;
		}
		if (update.sessionUpdate === "config_option_update") {
			this.config(update.configOptions);
			return true;
		}
		if (update.sessionUpdate === "current_mode_update") {
			if (this.legacy)
				this.legacy = { ...this.legacy, current: update.currentModeId };
			return true;
		}
		return false;
	}

	async select(
		agent: ClientContext,
		sessionId: string,
		target: string,
		kind: "mode" | AcpSelectorCommand = "mode",
	) {
		const sel = kind === "mode" ? this.selection : this.selectors[kind];
		if (!sel?.modes.some((item) => item.id === target)) {
			return {
				result: "unsupported",
				detail:
					kind !== "mode"
						? this.commandHelp(kind)
						: "The agent did not advertise this ACP mode.",
			};
		}
		if (sel.current === target)
			return kind !== "mode"
				? { result: "ok" }
				: { result: "ok", mode: target };
		const opts = {
			cancellationSignal: AbortSignal.timeout(CALL_TIMEOUT_MS),
			stopWaitingOnCancel: true,
		};
		if (sel.configId) {
			const res = await agent.request(
				"session/set_config_option",
				{ sessionId, configId: sel.configId, value: target },
				opts,
			);
			this.config(res.configOptions);
		} else {
			await agent.request(
				"session/set_mode",
				{ sessionId, modeId: target },
				opts,
			);
			if (this.legacy === sel) this.legacy = { ...sel, current: target };
		}
		if (kind !== "mode") {
			return this.selectors[kind]?.current === target
				? { result: "ok" }
				: {
						result: "failed",
						detail: `The ACP agent did not report the selected ${kind}.`,
					};
		}
		const mode = this.selection?.current;
		return mode === target
			? { result: "ok", mode }
			: {
					result: "failed",
					mode,
					detail: "The ACP agent did not report the selected mode.",
				};
	}
}
