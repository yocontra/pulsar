import type { DaemonClient } from "./client.ts";
import { boundedArgumentChoices, boundedCommands } from "./command-choices.ts";

interface SessionModel {
	id: string;
	provider: string;
	name?: string;
	reasoning?: boolean;
	thinking?: { efforts?: string[] };
	thinkingLevelMap?: Record<string, unknown>;
}

export interface ControlContext {
	model?: SessionModel;
	modelRegistry?: { getAvailable(): SessionModel[] };

	isIdle?(): boolean;
	abort?(): void;
	/**
	 * omp: its session modes (plan, vibe, goal, loop), from outside the TUI.
	 * `set` answers `{ok, error?}` (`busy`, `conflict`, `disabled`, ...).
	 */
	sessionModes?: {
		getState?(): Record<string, unknown> | null | undefined;
		set?(req: { mode: "plan" | "vibe"; action: "enter" | "exit" }):
			| Promise<{
					ok?: boolean;
					code?: unknown;
					error?: unknown;
					message?: unknown;
			  }>
			| { ok?: boolean; code?: unknown; error?: unknown; message?: unknown };
	};
}

export interface ControlApi {
	setModel?(model: SessionModel): Promise<boolean>;
	getThinkingLevel?(): string | undefined;
	setThinkingLevel?(level: string): void;

	/**
	 * pi: runs input as if typed (extension commands, prompt templates,
	 * `/skill:name`) when `expandPromptTemplates` is set and the session is
	 * idle. omp's never runs commands.
	 */
	sendUserMessage?(text: string, options?: Record<string, unknown>): unknown;
	/** pi and omp: extension commands, prompt templates and skills. */
	getCommands?(): Array<{
		name?: string;
		description?: string;
		source?: string;
		sourceInfo?: { path?: string };
		path?: string;
	}>;
}

function modelKey(model: SessionModel) {
	return `${model.provider}/${model.id}`;
}

function effortChoices(model: SessionModel, harness: string): string[] {
	if (!model.reasoning) return [];
	if (harness === "omp") return ["off", ...(model.thinking?.efforts ?? [])];
	// Pi maps unavailable levels to null and opts models into xhigh and max.
	return ["off", "minimal", "low", "medium", "high", "xhigh", "max"].filter(
		(level) => {
			const mapped = model.thinkingLevelMap?.[level];
			return (
				mapped !== null &&
				(mapped !== undefined || (level !== "xhigh" && level !== "max"))
			);
		},
	);
}

export function extensionCommands(
	pi: ControlApi,
	ctx: ControlContext | undefined,
	harness: string,
) {
	const list = pi.getCommands?.() ?? [];
	const settings = [];
	if (pi.setModel && ctx?.modelRegistry) {
		const current = ctx.model && modelKey(ctx.model);
		const choices = ctx.modelRegistry.getAvailable().map((m) => ({
			value: modelKey(m),
			label: `${m.name ?? m.id} (${m.provider})`,
		}));
		if (choices.length)
			settings.push({
				name: "model",
				description: "Select the session model",
				source: "agent",
				...(current && { currentArgument: current }),
				argumentChoices: boundedArgumentChoices(choices, current),
			});
	}
	if (pi.getThinkingLevel && pi.setThinkingLevel && ctx?.model) {
		const choices = effortChoices(ctx.model, harness);
		if (choices.length > 1)
			settings.push({
				name: "effort",
				description: "Select the session reasoning effort",
				source: "agent",
				currentArgument: pi.getThinkingLevel() ?? "off",
				argumentChoices: choices.map((value) => ({ value, label: value })),
			});
	}
	return [
		...settings,
		...boundedCommands(
			list
				.filter(
					(c) =>
						typeof c.name === "string" &&
						/^[A-Za-z0-9][A-Za-z0-9:_.-]{0,127}$/.test(c.name),
				)
				.map((c) => ({
					name: c.name,
					description: c.description?.slice(0, 300),
					source: c.source,
					...(c.source === "skill" &&
						harness === "omp" &&
						(!pi.sendUserMessage || !(c.sourceInfo?.path || c.path)) && {
							terminalOnly: true,
						}),
					path: c.sourceInfo?.path ?? c.path,
				})),
		),
	];
}

/**
 * The extension's answer to a `control` request from the daemon
 * (src/service/controls.ts): its commands, omp's session modes, or a command
 * line to run while idle. OMP exposes installed skills by file path.
 */
export async function answerControl(
	req: { kind?: string; mode?: string; line?: string },
	host: {
		pi: ControlApi;
		ctx: ControlContext | undefined;
		harness: string;
		settingsDuringTurn?: boolean;
	},
): Promise<Record<string, unknown>> {
	const { pi, ctx, harness } = host;
	if (req.kind === "commands") {
		return { result: "ok", commands: extensionCommands(pi, ctx, harness) };
	}
	if (
		req.kind === "mode.get" ||
		req.kind === "mode.set" ||
		req.kind === "mode.vibe.set"
	) {
		const modes = ctx?.sessionModes;
		if (!modes?.getState || !modes.set)
			return {
				result: "unsupported",
				detail: `${harness} has no mode control here`,
			};
		const status = (state: Record<string, unknown>, mode: string) => {
			const value = state[mode];
			return typeof value === "object" && value
				? (value as { status?: unknown }).status
				: value;
		};
		const current = (state: Record<string, unknown>) => {
			for (const mode of ["goal", "loop", "plan", "vibe"] as const) {
				const value = status(state, mode);
				if (
					value === true ||
					value === "active" ||
					value === "on" ||
					value === "enabled" ||
					value === "paused"
				)
					return mode;
			}
			return "default";
		};
		const state = modes.getState();
		if (!state || status(state, "plan") == null)
			return { result: "unsupported", detail: "OMP did not report a mode" };
		const mode = current(state);
		const supported = status(state, "vibe") != null;
		const locked = mode === "goal" || mode === "loop";
		const detail = locked
			? `Manage ${mode} mode in the OMP terminal.`
			: undefined;
		if (req.kind === "mode.get")
			return {
				result: "ok",
				mode,
				...(supported && { vibe: true }),
				...((locked || ctx?.isIdle?.() === false) && {
					canSwitch: false,
					detail: detail ?? "Switch modes when the session is idle.",
				}),
			};
		const target = req.kind === "mode.vibe.set" ? "vibe" : req.mode;
		if (
			locked ||
			(target !== "default" &&
				target !== "plan" &&
				!(supported && target === "vibe"))
		)
			return {
				result: "unsupported",
				mode,
				detail: detail ?? "Choose an available OMP mode.",
			};
		if (target === mode && status(state, mode) !== "paused")
			return { result: "ok", mode };
		if (target !== "default" && mode !== "default" && target !== mode)
			return {
				result: "failed",
				mode,
				detail: "Select Default before switching between Plan and Vibe.",
			};
		const r =
			target === "default" && mode !== "default"
				? await modes.set({ mode, action: "exit" })
				: target === "plan" || target === "vibe"
					? await modes.set({ mode: target, action: "enter" })
					: undefined;
		const after = modes.getState();
		const confirmed =
			after && status(after, "plan") != null ? current(after) : null;
		if (
			!r?.ok ||
			confirmed !== target ||
			status(after ?? {}, target) === "paused"
		) {
			const code = String(r?.code ?? r?.error ?? "failed");
			return {
				result:
					code === "busy"
						? "busy"
						: code === "disabled"
							? "unsupported"
							: "failed",
				detail:
					typeof r?.message === "string"
						? r.message
						: "OMP did not confirm the mode change.",
				mode: confirmed,
			};
		}
		return { result: "ok", mode: confirmed };
	}

	if (req.kind === "setting" && typeof req.line === "string") {
		if (!ctx || (!host.settingsDuringTurn && !ctx.isIdle?.()))
			return {
				result: "busy",
				detail: "Change settings when the session is idle",
			};
		const [, name, value] = /^\/(model|effort) +(.+)$/.exec(req.line) ?? [];
		if (name === "model" && pi.setModel) {
			const selected = ctx.modelRegistry
				?.getAvailable()
				.find((m) => modelKey(m) === value);
			if (
				selected &&
				(await pi.setModel(selected)) &&
				ctx.model &&
				modelKey(ctx.model) === value
			)
				return { result: "ok" };
		}
		if (
			name === "effort" &&
			value &&
			ctx.model &&
			pi.setThinkingLevel &&
			pi.getThinkingLevel &&
			effortChoices(ctx.model, harness).includes(value)
		) {
			pi.setThinkingLevel(value);
			if ((pi.getThinkingLevel() ?? "off") === value) return { result: "ok" };
		}
		return {
			result: "unsupported",
			detail: "Choose a setting offered by the current session",
		};
	}
	if (req.kind === "command" && typeof req.line === "string") {
		if (!pi.sendUserMessage || (harness !== "pi" && harness !== "omp"))
			return { result: "unsupported", detail: "This host cannot submit input" };
		if (ctx?.isIdle && !ctx.isIdle())
			return {
				result: "busy",
				detail: "Send the command when the session is idle",
			};
		let submission: unknown;
		if (harness === "omp") {
			const [, name, args] = /^\/(\S+)(?:\s+(.+))?$/.exec(req.line) ?? [];
			const entry = pi
				.getCommands?.()
				.find((c) => c.name === name && c.source === "skill");
			const path = entry?.sourceInfo?.path ?? entry?.path;
			if (!path)
				return {
					result: "unsupported",
					detail: "This command needs the OMP terminal",
				};
			submission = pi.sendUserMessage(
				`Read the installed skill at ${JSON.stringify(path)} and follow its instructions.${args ? `\n\nUser request: ${args}` : ""}`,
			);
		} else {
			submission = pi.sendUserMessage(req.line, {
				expandPromptTemplates: true,
			});
		}
		// Some host APIs resolve after the whole model turn. Report receipt once
		// the session becomes busy, without timing out a long skill invocation.
		if (
			submission &&
			typeof (submission as PromiseLike<unknown>).then === "function" &&
			ctx?.isIdle
		) {
			const settled = Promise.resolve(submission);
			settled.catch(() => {});
			let timer: ReturnType<typeof setInterval> | undefined;
			try {
				await Promise.race([
					settled,
					new Promise<void>((resolve, reject) => {
						const start = Date.now();
						timer = setInterval(() => {
							try {
								if (!ctx.isIdle?.()) resolve();
								else if (Date.now() - start >= 3500)
									reject(
										new Error(
											"The host did not confirm that it started the command.",
										),
									);
							} catch (error) {
								reject(error);
							}
						}, 50);
					}),
				]);
			} finally {
				clearInterval(timer);
			}
		} else {
			await submission;
		}
		return { result: "ok" };
	}
	return { result: "unsupported", detail: "unknown request" };
}

/** Use the host context bound to this extension connection when Stop arrives. */
export function registerExtensionControls(
	client: Pick<DaemonClient, "on" | "call">,
	harness: string,
	pi: ControlApi,
	context: () => ControlContext | undefined,
) {
	client.on("interrupt", (data) => {
		const { requestId } = data as { requestId: string };
		let result: "interrupted" | "pending" | "not-running" | "unsupported" =
			"unsupported";
		let detail: string | undefined;
		try {
			const ctx = context();
			if (!ctx?.abort || !ctx.isIdle) detail = "this host has no abort";
			else if (ctx.isIdle()) result = "not-running";
			else {
				ctx.abort();
				result = "pending";
				if (ctx.isIdle()) result = "interrupted";
				else
					detail = `Stop requested. Waiting for ${harness} to finish the current turn.`;
			}
		} catch (e) {
			detail = (e as Error).message;
		}
		client
			.call("interrupt_result", { requestId, result, detail })
			.catch(() => {});
	});

	// Modes and slash commands from the app (src/service/controls.ts). The
	// daemon asks; this answers once with `control_result`.
	client.on("control", (data) => {
		const req = data as {
			requestId: string;
			kind?: string;
			mode?: string;
			line?: string;
		};
		void (async (): Promise<Record<string, unknown>> => {
			try {
				const ctx = context();
				if (!ctx)
					return { result: "unsupported", detail: "No active session context" };
				return await answerControl(req, { pi, ctx, harness });
			} catch (e) {
				return { result: "failed", detail: (e as Error).message };
			}
		})().then((answer) =>
			client
				.call("control_result", { requestId: req.requestId, ...answer })
				.catch(() => {}),
		);
	});
}
