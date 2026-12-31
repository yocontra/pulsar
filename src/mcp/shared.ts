import type { RoomMessageInfo } from "../http/wire.ts";
import type { schema as $ } from "../mcp-server.ts";
import type { Message, PublicAgent, Receipt } from "../types.ts";

export const RESPOND_STATES = ["working", "reply", "done", "declined"] as const;

export type SendResult = {
	message: Message;
	receipts: Receipt[];
	roomMessage?: RoomMessageInfo;
	wokenWaiters?: number;
};

export type ToolMeta = Record<string, unknown> | undefined;

export function toHuman(id: string): boolean {
	return (
		id === "operator" || id.startsWith("operator:") || /(^|\/)user:/.test(id)
	);
}

export function text(t: string) {
	return { content: [{ type: "text" as const, text: t }] };
}

export function errorText(e: unknown) {
	return {
		content: [
			{ type: "text" as const, text: `pulsar: ${(e as Error).message}` },
		],
		isError: true,
	};
}

export interface PulsarToolSession {
	me: PublicAgent | null;
	call<T>(method: string, params?: unknown, timeoutMs?: number): Promise<T>;
	callQuiet?<T>(
		method: string,
		params?: unknown,
		timeoutMs?: number,
	): Promise<T>;
	unread?: number | null;
	unreadAt?: number;
	closeTool?(): void;
}

export interface McpToolDef {
	title: string;
	description: string;
	input: ReturnType<typeof $.object>;
	readOnly?: boolean;
	hidden?: boolean;
	positional?: string[];
}

export interface McpToolCtx {
	tool<A>(
		name: string,
		def: McpToolDef,
		run: (s: PulsarToolSession, args: A) => Promise<ReturnType<typeof text>>,
	): void;
	withInboxNote(
		s: PulsarToolSession,
		body: string,
	): Promise<ReturnType<typeof text>>;
	clearTold(agentId: string): void;
	waitReply(
		s: PulsarToolSession,
		id: string,
		timeout: number,
	): Promise<import("../format.ts").WaitAnswer>;
	priority: ReturnType<typeof $.oneOf>;
}
