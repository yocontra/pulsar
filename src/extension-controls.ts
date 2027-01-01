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

export interface SessionModeRequest {
	mode: "plan" | "vibe" | "precise" | "goal" | "loop";
	action: "enter" | "exit" | "pause" | "resume" | "drop";
	objective?: string;
	tokenBudget?: number;
	prompt?: string;
}

export interface ControlContext {
	model?: SessionModel;
	modelRegistry?: { getAvailable(): SessionModel[] };

	isIdle?(): boolean;
	abort?(): void;
	compact?(options?: string | Record<string, unknown>): Promise<void> | void;
	getContextUsage?(): unknown;
	getAsyncJobSnapshot?(): {
		running?: Array<{
			id?: string;
			type?: string;
			label?: string;
			command?: string;
		}>;
	} | null;
	cancelAsyncJob?(id: string): boolean;
	sessionManager?: {
		getSessionId?(): string | undefined;
		getSessionFile?(): string | undefined;
		getSessionName?(): string | undefined;
	};
	sessionModes?: {
		getState?(): Record<string, unknown> | null | undefined;
		set?(req: SessionModeRequest):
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
	setSessionName?(name: string): Promise<void> | void;
	getSessionName?(): string | undefined;
	getActiveTools?(): string[];
	getAllTools?(): Array<{ name?: string }>;

	sendUserMessage?(text: string, options?: Record<string, unknown>): unknown;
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

export function extensionNativeBuiltins(
	pi: ControlApi,
	ctx: ControlContext | undefined,
	harness: string,
): string[] {
	const out: string[] = [];
	if (pi.setSessionName) out.push(harness === "omp" ? "rename" : "name");
	if (ctx?.compact) out.push("compact");
	if (
		harness === "omp" &&
		ctx?.sessionModes?.getState &&
		ctx?.sessionModes?.set
	) {
		out.push("plan", "vibe", "goal", "loop");
	}
	if (ctx?.getContextUsage) out.push("context");
	if (ctx?.sessionManager || ctx?.model) out.push("session");
	if (harness === "omp" && ctx?.getAsyncJobSnapshot) out.push("jobs");
	if (harness === "omp" && (pi.getActiveTools || pi.getAllTools))
		out.push("tools");
	return out;
}

function formatContextUsage(raw: unknown): string {
	if (!raw || typeof raw !== "object") return "No context usage reported.";
	const u = raw as Record<string, unknown>;
	const tokens = u.tokens ?? u.usedTokens ?? u.used;
	const limit = u.contextWindow ?? u.maxTokens ?? u.limit;
	const pct = u.percent ?? u.percentage;
	const parts: string[] = [];
	if (typeof tokens === "number") {
		parts.push(
			`Tokens: ${tokens.toLocaleString()}${typeof limit === "number" ? ` / ${limit.toLocaleString()}` : ""}`,
		);
	}
	if (typeof pct === "number") parts.push(`${Math.round(pct)}% used`);
	if (parts.length) return parts.join(" · ");
	try {
		return JSON.stringify(raw).slice(0, 3000);
	} catch {
		return "Context usage available.";
	}
}

function modeSetReply(
	r:
		| {
				ok?: boolean;
				code?: unknown;
				error?: unknown;
				message?: unknown;
		  }
		| undefined,
	okDetail: string,
	fallback: string,
): Record<string, unknown> {
	if (r?.ok) return { result: "ok", detail: okDetail };
	const code = String(r?.code ?? r?.error ?? "failed");
	return {
		result:
			code === "busy" ? "busy" : code === "disabled" ? "unsupported" : "failed",
		detail: typeof r?.message === "string" ? r.message : fallback,
	};
}

function modeStatusOf(
	state: Record<string, unknown> | null | undefined,
	mode: string,
): unknown {
	const value = state?.[mode];
	return typeof value === "object" && value
		? (value as { status?: unknown }).status
		: value;
}

function formatModeEntry(
	label: string,
	state: Record<string, unknown> | null | undefined,
	mode: "goal" | "loop",
): string {
	const entry = state?.[mode];
	if (!entry || typeof entry !== "object") {
		const s = entry;
		if (!s || s === "off" || s === "inactive" || s === "disabled")
			return `No active ${label}.`;
		return `${label}: ${String(s)}`;
	}
	const obj = entry as Record<string, unknown>;
	const status = String(obj.status ?? "unknown");
	if (status === "off" || status === "inactive" || status === "disabled")
		return `No active ${label}.`;
	const details = [
		`${label}: ${status}`,
		typeof obj.objective === "string" && obj.objective
			? `Objective: ${obj.objective}`
			: null,
		typeof obj.prompt === "string" && obj.prompt
			? `Prompt: ${obj.prompt}`
			: null,
	].filter(Boolean);
	return details.join("\n").slice(0, 3000);
}

export async function answerControl(
	req: { kind?: string; mode?: string; line?: string },
	host: {
		pi: ControlApi;
		ctx: ControlContext | undefined;
		harness: string;
		settingsDuringTurn?: boolean;
		onNameChanged?: () => void;
	},
): Promise<Record<string, unknown>> {
	const { pi, ctx, harness } = host;
	if (req.kind === "commands") {
		return {
			result: "ok",
			commands: extensionCommands(pi, ctx, harness),
			nativeBuiltins: extensionNativeBuiltins(pi, ctx, harness),
		};
	}
	if (
		req.kind === "mode.get" ||
		req.kind === "mode.set" ||
		req.kind === "mode.vibe.set"
	) {
		const modes = ctx?.sessionModes;
		if (!modes?.getState || (!modes.set && req.kind !== "mode.get"))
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
				if (
					value != null &&
					value !== false &&
					!["off", "inactive", "disabled"].includes(String(value))
				)
					return null;
			}
			return "default";
		};
		const state = modes.getState();
		if (!state || status(state, "plan") == null)
			return { result: "unsupported", detail: "OMP did not report a mode" };
		const mode = current(state);
		if (!mode)
			return {
				result: "unsupported",
				detail: "The host reported an unknown mode.",
			};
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
				...((!modes.set || locked || ctx?.isIdle?.() === false) && {
					canSwitch: false,
					detail: !modes.set
						? "This session only reports mode."
						: (detail ?? "Switch modes when the session is idle."),
				}),
			};
		if (!modes.set) return { result: "unsupported", mode };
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
	if (req.kind === "builtin" && typeof req.line === "string") {
		const [, name = "", rawArgs = ""] =
			/^\/(\S+)(?:\s+([\s\S]+))?$/.exec(req.line) ?? [];
		const args = rawArgs.trim();
		const lower = args.toLowerCase();
		const busy = () => ({
			result: "busy",
			detail: `Run /${name} when the session is idle.`,
		});
		const unsup = (detail = `Run /${name} in the ${harness} terminal.`) => ({
			result: "unsupported",
			detail,
		});
		switch (name) {
			case "rename":
			case "name": {
				if (
					(harness === "omp" && name !== "rename") ||
					(harness === "pi" && name !== "name") ||
					!pi.setSessionName
				)
					return unsup();
				if (!args)
					return { result: "failed", detail: `Usage: /${name} <name>` };
				await pi.setSessionName(args);
				host.onNameChanged?.();
				return { result: "ok", detail: `Session renamed to ${args}` };
			}
			case "compact": {
				if (!ctx?.compact) return unsup();
				if (ctx.isIdle?.() === false) return busy();
				await ctx.compact(args || undefined);
				return { result: "ok", detail: "Compacted conversation context." };
			}
			case "plan": {
				if (harness !== "omp" || !ctx?.sessionModes?.set) return unsup();
				if (ctx.isIdle?.() === false) return busy();
				const exiting = /^(?:exit|off|stop)$/i.test(args);
				const r = await ctx.sessionModes.set({
					mode: "plan",
					action: exiting ? "exit" : "enter",
				});
				if (!r?.ok) return modeSetReply(r, "", "OMP did not change plan mode.");
				if (
					!exiting &&
					args &&
					!/^(?:enter|on)$/i.test(args) &&
					pi.sendUserMessage
				) {
					await pi.sendUserMessage(args);
					return { result: "ok", detail: "Entered plan mode and sent prompt." };
				}
				return {
					result: "ok",
					detail: exiting ? "Exited plan mode." : "Entered plan mode.",
				};
			}
			case "vibe": {
				if (
					harness !== "omp" ||
					!ctx?.sessionModes?.getState ||
					!ctx?.sessionModes?.set
				)
					return unsup();
				if (ctx.isIdle?.() === false) return busy();
				const cur = modeStatusOf(ctx.sessionModes.getState(), "vibe");
				const active = cur === "active" || cur === "on" || cur === true;
				const action =
					/^(?:exit|off|stop)$/i.test(args) || (!args && active)
						? "exit"
						: "enter";
				const r = await ctx.sessionModes.set({ mode: "vibe", action });
				return modeSetReply(
					r,
					action === "exit" ? "Exited vibe mode." : "Entered vibe mode.",
					"OMP did not change vibe mode.",
				);
			}
			case "goal": {
				if (
					harness !== "omp" ||
					!ctx?.sessionModes?.getState ||
					!ctx?.sessionModes?.set
				)
					return unsup();
				if (!args || lower === "status")
					return {
						result: "ok",
						detail: formatModeEntry(
							"Goal",
							ctx.sessionModes.getState(),
							"goal",
						),
					};
				if (ctx.isIdle?.() === false) return busy();
				if (lower === "pause")
					return modeSetReply(
						await ctx.sessionModes.set({ mode: "goal", action: "pause" }),
						"Paused goal.",
						"OMP did not pause the goal.",
					);
				if (lower === "resume")
					return modeSetReply(
						await ctx.sessionModes.set({ mode: "goal", action: "resume" }),
						"Resumed goal.",
						"OMP did not resume the goal.",
					);
				if (/^(?:drop|clear|stop|off)$/i.test(args))
					return modeSetReply(
						await ctx.sessionModes.set({ mode: "goal", action: "drop" }),
						"Dropped goal.",
						"OMP did not drop the goal.",
					);
				const objective = args.replace(/^set\s+/i, "").trim();
				if (!objective)
					return { result: "failed", detail: "Usage: /goal <objective>" };
				return modeSetReply(
					await ctx.sessionModes.set({
						mode: "goal",
						action: "enter",
						objective,
					}),
					`Goal set: ${objective}`,
					"OMP did not set the goal.",
				);
			}
			case "loop": {
				if (
					harness !== "omp" ||
					!ctx?.sessionModes?.getState ||
					!ctx?.sessionModes?.set
				)
					return unsup();
				if (!args || lower === "status")
					return {
						result: "ok",
						detail: formatModeEntry(
							"Loop",
							ctx.sessionModes.getState(),
							"loop",
						),
					};
				if (ctx.isIdle?.() === false) return busy();
				if (/^(?:exit|stop|off|clear|drop)$/i.test(args))
					return modeSetReply(
						await ctx.sessionModes.set({ mode: "loop", action: "exit" }),
						"Stopped loop mode.",
						"OMP did not stop loop mode.",
					);
				return modeSetReply(
					await ctx.sessionModes.set({
						mode: "loop",
						action: "enter",
						prompt: args,
					}),
					`Loop started: ${args}`,
					"OMP did not start loop mode.",
				);
			}
			case "context": {
				if (!ctx?.getContextUsage) return unsup();
				return {
					result: "ok",
					detail: formatContextUsage(ctx.getContextUsage()),
				};
			}
			case "session": {
				if (!ctx?.sessionManager && !ctx?.model) return unsup();
				const lines = [
					ctx.sessionManager?.getSessionId?.()
						? `Session: ${ctx.sessionManager.getSessionId!()}`
						: null,
					(ctx.sessionManager?.getSessionName?.() ?? pi.getSessionName?.())
						? `Name: ${ctx.sessionManager?.getSessionName?.() ?? pi.getSessionName?.()}`
						: null,
					ctx.model ? `Model: ${modelKey(ctx.model)}` : null,
					pi.getThinkingLevel?.() ? `Effort: ${pi.getThinkingLevel()}` : null,
					ctx.getContextUsage
						? formatContextUsage(ctx.getContextUsage())
						: null,
				].filter((l): l is string => l !== null);
				return {
					result: "ok",
					detail: lines.join("\n").slice(0, 3000) || "Session active.",
				};
			}
			case "jobs": {
				if (harness !== "omp" || !ctx?.getAsyncJobSnapshot) return unsup();
				const running = ctx.getAsyncJobSnapshot()?.running ?? [];
				if (lower === "kill all" && ctx.cancelAsyncJob) {
					let killed = 0;
					for (const job of running)
						if (job.id && ctx.cancelAsyncJob(job.id)) killed++;
					return {
						result: "ok",
						detail: killed
							? `Cancelled ${killed} background job${killed === 1 ? "" : "s"}.`
							: "No running background jobs to cancel.",
					};
				}
				if (lower.startsWith("kill ") && ctx.cancelAsyncJob) {
					const id = args.slice(5).trim();
					if (!id)
						return { result: "failed", detail: "Usage: /jobs kill <id>" };
					return ctx.cancelAsyncJob(id)
						? { result: "ok", detail: `Cancelled job ${id}.` }
						: { result: "failed", detail: `Could not cancel job ${id}.` };
				}
				if (!running.length)
					return { result: "ok", detail: "No running background jobs." };
				const rows = running.slice(0, 30).map((j) => {
					const label = j.label ?? j.command ?? j.type ?? "job";
					return `${j.id ?? "job"}: ${label}`;
				});
				return { result: "ok", detail: rows.join("\n").slice(0, 3000) };
			}
			case "tools": {
				if (harness !== "omp" || (!pi.getActiveTools && !pi.getAllTools))
					return unsup();
				const names = pi.getActiveTools
					? pi.getActiveTools()
					: (pi.getAllTools?.() ?? [])
							.map((t) => t.name)
							.filter((n): n is string => typeof n === "string");
				return {
					result: "ok",
					detail: names.length
						? names.join(", ").slice(0, 3000)
						: "No active tools.",
				};
			}
			default:
				return unsup();
		}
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

export function registerExtensionControls(
	client: Pick<DaemonClient, "on" | "call">,
	harness: string,
	pi: ControlApi,
	context: () => ControlContext | undefined,
	approvalMode?: () => Promise<string | undefined> | undefined,
	onNameChanged?: () => void,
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
				const reply = await answerControl(req, {
					pi,
					ctx,
					harness,
					onNameChanged,
				});
				if (req.kind === "mode.get" && harness === "omp") {
					const policy = await approvalMode?.();
					if (policy) reply.permissionPolicy = policy;
				}
				return reply;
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
