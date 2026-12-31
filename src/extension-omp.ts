import { basename, isAbsolute } from "node:path";
import { DaemonClient } from "./client.ts";
import {
	type ControlApi,
	type ControlContext,
	extensionCommands,
	registerExtensionControls,
} from "./extension-controls.ts";
import {
	type LinkEvent,
	type LinkState,
	linkTransition,
} from "./extension-link-state.ts";
import { ompChildKey, ompRootId } from "./harnesses/omp-child-id.ts";
import {
	type InputSchema,
	type Prop,
	type ToolResult,
	validateToolInput,
} from "./mcp-server.ts";
import {
	PULSAR_TOOL_INSTRUCTIONS,
	PULSAR_TOOLS_LINE,
	type PulsarToolSession,
	registerPulsarTools,
} from "./mcp-tools.ts";
import { RpcError } from "./rpc.ts";
import type { DeliveredMessage, PublicAgent, Registration } from "./types.ts";
import { deliverNow, PROTOCOL_VERSION } from "./types.ts";
import { VERSION } from "./version.ts";

export interface OmpChildContext extends ControlContext {
	agent?: { kind?: string };
	cwd?: string;
	sessionManager?: {
		getSessionId?(): string | undefined;
		getSessionFile?(): string | undefined;
	};
}

export interface OmpChildTool {
	name: string;
	label: string;
	description: string;
	parameters: unknown;
	promptGuidelines: string[];
	loadMode: "essential";
	approval: "read" | "write";
	execute: (
		id: string,
		params: Record<string, unknown>,
		signal: AbortSignal | undefined,
		update: unknown,
		context: OmpChildContext,
	) => Promise<ToolResult & { details: null }>;
}

export interface OmpChildApi extends ControlApi {
	registerTool?(tool: OmpChildTool): void;
	typebox?: { Type?: TypeBox };
	getAllTools?(): Array<{ name: string; mcpServerName?: string }>;
	sendMessage(
		message: {
			customType: string;
			content: string;
			display: boolean;
			details?: unknown;
		},
		options: { triggerTurn: boolean; deliverAs: string },
	): unknown;
}

type Client = Pick<
	DaemonClient,
	"connected" | "call" | "on" | "onClose" | "close"
> & {
	connect(autoStart?: boolean): Promise<unknown>;
};

interface TypeBox {
	Object(properties: Record<string, unknown>): unknown;
	String(options?: Record<string, unknown>): unknown;
	Integer(options?: Record<string, unknown>): unknown;
	Boolean(options?: Record<string, unknown>): unknown;
	Array(item: unknown, options?: Record<string, unknown>): unknown;
	Literal(value: string): unknown;
	Union(members: unknown[], options?: Record<string, unknown>): unknown;
	Optional(member: unknown): unknown;
}

function extensionSchema(t: TypeBox, schema: InputSchema) {
	const required = new Set(schema.required);
	function convert(prop: Prop) {
		const { type, enum: values, items: _items, ...options } = prop;
		switch (type) {
			case "string":
				return values
					? t.Union(
							values.map((value) => t.Literal(value)),
							options,
						)
					: t.String(options);
			case "integer":
				return t.Integer(options);
			case "boolean":
				return t.Boolean(options);
			case "array":
				return t.Array(t.String(), options);
		}
	}
	return t.Object(
		Object.fromEntries(
			Object.entries(schema.properties).map(([key, prop]) => {
				const parameter = convert(prop);
				return [key, required.has(key) ? parameter : t.Optional(parameter)];
			}),
		),
	);
}

interface Route {
	sessionId: string;
	file: string;
	key: string;
}

function childRoute(ctx: OmpChildContext | undefined): Route | null {
	try {
		if (ctx?.agent?.kind !== "sub") return null;
		const file = ctx.sessionManager?.getSessionFile?.();
		if (!file || !isAbsolute(file) || !file.endsWith(".jsonl")) return null;
		const key = basename(file, ".jsonl");
		if (!/^[A-Za-z0-9._-]{1,100}$/.test(key)) return null;
		const sessionId = ctx.sessionManager?.getSessionId?.();
		return sessionId ? { file, key, sessionId } : null;
	} catch {
		return null;
	}
}

export function isOmpChild(ctx: OmpChildContext | undefined): boolean {
	try {
		return ctx?.agent?.kind === "sub";
	} catch {
		return false;
	}
}

export function registerOmpTools(
	api: OmpChildApi,
	session: PulsarToolSession,
	owns: (ctx: OmpChildContext) => boolean,
) {
	if (!api.typebox?.Type) return;
	registerHostTools(api, "pulsar_", (ctx) => (owns(ctx) ? session : null));
}

export function registerHostTools(
	api: OmpChildApi,
	prefix: string,
	resolve: (context: OmpChildContext) => PulsarToolSession | null,
) {
	const error = (text: string): ToolResult & { details: null } => ({
		content: [{ type: "text", text }],
		isError: true,
		details: null,
	});

	const t = api.typebox?.Type;
	const names = new Set<string>();
	if (!api.registerTool) return names;
	registerPulsarTools(
		(tool) => {
			if (tool.hidden) return;
			const respond = tool.name === "respond";
			const schema = respond
				? { ...tool.inputSchema, required: ["message_id"] }
				: tool.inputSchema;
			const name = `${prefix}${tool.name}`;
			names.add(name);
			api.registerTool?.({
				name,
				label: tool.title,
				description: tool.description,
				parameters: t ? extensionSchema(t, schema) : schema,
				loadMode: "essential",
				approval: tool.annotations?.readOnlyHint ? "read" : "write",
				promptGuidelines: respond
					? [
							PULSAR_TOOL_INSTRUCTIONS.replace(
								PULSAR_TOOLS_LINE,
								`Use the local ${prefix} tools to speak as this session.`,
							),
						]
					: [],
				async execute(_id, input, signal, _update, context) {
					const sender = resolve(context);
					if (!sender)
						return error("Pulsar requires the matching host session.");
					if (signal?.aborted) return error("Pulsar tool cancelled.");
					const args = respond ? { state: "reply", ...input } : input;
					const problem = validateToolInput(tool.inputSchema, args);
					if (problem) return error(problem);
					const answer = await tool.handler(args as never, { sender });
					return { ...answer, details: null };
				},
			});
		},
		async (meta) => meta?.sender as PulsarToolSession,
	);
	return names;
}

export function deliverExtensionMessage(
	api: Pick<OmpChildApi, "sendMessage">,
	message: Pick<DeliveredMessage, "id" | "from" | "priority">,
	text: string,
	ctx: ControlContext | undefined,
) {
	return api.sendMessage(
		{
			customType: "pulsar",
			content: text,
			display: true,
			details: { id: message.id, from: message.from.name },
		},
		{
			triggerTurn: true,
			deliverAs: deliverNow(message.priority, ctx?.isIdle?.() === true)
				? "steer"
				: "followUp",
		},
	);
}

export function ompChildMessaging(
	api: OmpChildApi,
	client: Client = new DaemonClient(),
) {
	let route: Route | null = null;
	let current: OmpChildContext | undefined;
	function ownsRoute(context: OmpChildContext | undefined) {
		const next = childRoute(context);
		return (
			!!next && next.file === route?.file && next.sessionId === route.sessionId
		);
	}
	let link: LinkState = { state: "idle" };
	const move = (event: LinkEvent) => {
		const next = linkTransition(link, event);
		if (next) link = next;
		return next;
	};
	const stopped = () => link.state === "stopped";
	const ready = () => link.state === "bound";
	const session: PulsarToolSession = {
		me: null,
		async call(method, params, timeoutMs) {
			await connect();
			if (stopped()) throw new RpcError("closed", "OMP child session ended.");
			if (!ready() || !client.connected)
				throw new Error("Pulsar child connection is unavailable.");
			return client.call(method, params, timeoutMs);
		},
	};
	/** The try that runs in the state `connecting`. */
	let attempt: Promise<void> = Promise.resolve();
	let retry: ReturnType<typeof setTimeout> | undefined;
	const buffered: unknown[] = [];
	const pendingAcks = new Set<string>();

	async function ack(messageId: string) {
		try {
			await client.call("ack", { messageId, via: "extension" });
			pendingAcks.delete(messageId);
		} catch (e) {
			if (e instanceof RpcError) pendingAcks.delete(messageId);
		}
	}

	function connectLater(event: LinkEvent) {
		const next = move(event);
		if (next?.state !== "waiting") return;
		retry = setTimeout(
			() => {
				if (move({ type: "timer" })) attempt = tryBind();
			},
			Math.min(500 * 2 ** next.step, 15_000),
		);
		retry.unref?.();
	}

	async function bind() {
		const target = route;
		if (!target) return;
		await client.connect(false);
		if (stopped()) return client.close();
		const hello = await client.call<{ ompChildMessaging?: boolean }>("hello", {
			protocol: PROTOCOL_VERSION,
			version: VERSION,
		});
		if (stopped()) return client.close();
		if (hello.ompChildMessaging !== true) {
			move({ type: "unsupported" });
			return client.close();
		}
		let hasSkill = false;
		let hasSetting = false;
		try {
			for (const entry of extensionCommands(api, current, "omp")) {
				if (
					"path" in entry &&
					entry.source === "skill" &&
					!entry.terminalOnly &&
					entry.path
				)
					hasSkill = true;
				if ("argumentChoices" in entry && entry.argumentChoices.length)
					hasSetting = true;
			}
		} catch {}
		const registration: Registration = {
			harness: "omp",
			pid: process.pid,
			sessionId: null,
			cwd: current?.cwd ?? null,
			project: null,
			branch: null,
			tags: [],
			role: "extension",
			capabilities: [
				"steer",
				"stop",
				...(api.registerTool && api.typebox?.Type ? ["acks"] : []),
				...(hasSkill || hasSetting ? ["commands"] : []),
				...(hasSkill ? ["skills"] : []),
			],
			subagent: target,
		};
		const reply = await client.call<{ agent?: PublicAgent }>("hello", {
			protocol: PROTOCOL_VERSION,
			version: VERSION,
			registration,
		});
		if (stopped()) return client.close();
		if (
			!reply.agent?.id?.endsWith(`/sub:${ompChildKey(target.sessionId)}`) ||
			!ompRootId(reply.agent.id.split("/sub:")[0]) ||
			target.sessionId !== reply.agent.sessionId
		) {
			move({ type: "unsupported" });
			throw new Error("Pulsar did not bind the OMP child connection");
		}
		if (!client.connected || !move({ type: "bound" }))
			throw new Error("The Pulsar child connection closed.");
		session.me = reply.agent;
		for (const id of pendingAcks) void ack(id);
		for (const data of buffered.splice(0)) void push(data);
	}

	async function tryBind() {
		try {
			await bind();
		} catch {
			buffered.length = 0;
			client.close();
			connectLater({ type: "failed", claimed: false });
		}
	}

	function connect() {
		if (route && move({ type: "open" })) {
			clearTimeout(retry);
			attempt = tryBind();
		}
		return link.state === "connecting" ? attempt : Promise.resolve();
	}

	async function push(data: unknown) {
		const { message, text } = (data ?? {}) as {
			message?: DeliveredMessage;
			text?: string;
		};
		if (!message?.id || typeof text !== "string" || !ready()) return;
		if (pendingAcks.has(message.id)) return ack(message.id);
		try {
			if (!ownsRoute(current)) throw new Error("OMP child session changed");
			await deliverExtensionMessage(api, message, text, current);
		} catch (e) {
			await client
				.call("nack", { messageId: message.id, reason: (e as Error).message })
				.catch(() => {});
			return;
		}
		if (pendingAcks.size >= 256) {
			const oldest = pendingAcks.values().next().value;
			if (oldest) pendingAcks.delete(oldest);
		}
		pendingAcks.add(message.id);
		await ack(message.id);
	}

	registerExtensionControls(client, "omp", api, () =>
		ready() && ownsRoute(current) ? current : undefined,
	);
	client.on("push", (data) => {
		if (ready()) void push(data);
		else if (link.state === "connecting" && buffered.length < 128)
			buffered.push(data);
	});
	client.onClose(() => {
		buffered.length = 0;
		connectLater({ type: "lost" });
	});

	return {
		start(ctx: OmpChildContext | undefined) {
			current = ctx;
			const next = childRoute(ctx);
			if (!next) return;
			if (!route) {
				route = next;
				registerOmpTools(
					api,
					session,
					(context) => !stopped() && ownsRoute(context),
				);
			}
			return connect();
		},
		observe(ctx: OmpChildContext | undefined) {
			if (isOmpChild(ctx)) current = ctx;
		},
		stop() {
			move({ type: "stop" });
			buffered.length = 0;
			clearTimeout(retry);
			client.close();
		},
		blockParentMcp(
			event: unknown,
			ctx: OmpChildContext | undefined,
			rootTools = false,
		) {
			if (!rootTools && !isOmpChild(ctx)) return;
			const call = event as { toolName?: unknown; input?: { path?: unknown } };
			const name = call?.toolName;
			if (typeof name !== "string") return;
			const readInbox =
				name === "read" &&
				typeof call.input?.path === "string" &&
				/(?:mcp:\/\/)?pulsar:\/\/inbox\b/i.test(call.input.path);
			if (
				readInbox ||
				/^mcp__pulsar_/i.test(name) ||
				api
					.getAllTools?.()
					.some(
						(tool) =>
							tool.name === name &&
							tool.mcpServerName?.toLowerCase() === "pulsar",
					)
			)
				return {
					block: true,
					reason: rootTools
						? "Use the local pulsar_ tools from this OMP session."
						: "Use the local pulsar_ tools from this OMP child session.",
				};
		},
	};
}
