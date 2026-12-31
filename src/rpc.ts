import type { Socket } from "node:net";

export type Frame =
	| { id: number; method: string; params?: unknown }
	| { id: number; result: unknown }
	| { id: number; error: { code: string; message: string; data?: unknown } }
	| { event: string; data: unknown };

const MAX_LINE = 2 * 1024 * 1024;

export const MAX_BACKLOG = 16 * 1024 * 1024;

export function writeFrame(socket: Socket, frame: Frame) {
	if (socket.destroyed || !socket.writable) return;
	if (socket.writableLength > MAX_BACKLOG) {
		socket.destroy(new Error("peer is not reading"));
		return;
	}
	socket.write(`${JSON.stringify(frame)}\n`);
}

export function readFrames(socket: Socket, onFrame: (f: Frame) => void) {
	let parts: Buffer[] = [];
	let pending = 0;
	const handle = (line: string) => {
		const text = line.trim();
		if (!text) return;
		let frame: unknown;
		try {
			frame = JSON.parse(text);
		} catch {
			return;
		}
		if (!frame || typeof frame !== "object" || Array.isArray(frame)) return;
		if ("event" in frame) {
			if (typeof frame.event !== "string") return;
		} else {
			if (!("id" in frame) || !Number.isSafeInteger(frame.id)) return;
			if ("method" in frame) {
				if (typeof frame.method !== "string") return;
			} else if ("error" in frame) {
				const error = frame.error;
				if (
					!error ||
					typeof error !== "object" ||
					!("code" in error) ||
					typeof error.code !== "string" ||
					!("message" in error) ||
					typeof error.message !== "string"
				)
					return;
			} else if (!("result" in frame)) return;
		}
		onFrame(frame as Frame);
	};

	socket.on("data", (data: Buffer | string) => {
		const chunk = typeof data === "string" ? Buffer.from(data) : data;
		let start = 0;
		let nl = chunk.indexOf(10);
		while (nl !== -1) {
			if (pending + nl - start > MAX_LINE) {
				parts = [];
				socket.destroy(new Error("frame too large"));
				return;
			}
			const tail = chunk.subarray(start, nl);
			const line = (
				parts.length
					? Buffer.concat([...parts, tail], pending + tail.length)
					: tail
			).toString("utf8");
			parts = [];
			pending = 0;
			handle(line);
			if (socket.destroyed) return;
			start = nl + 1;
			nl = chunk.indexOf(10, start);
		}
		if (start < chunk.length) {
			parts.push(start ? chunk.subarray(start) : chunk);
			pending += chunk.length - start;
			if (pending > MAX_LINE) {
				parts = [];
				socket.destroy(new Error("frame too large"));
			}
		}
	});
}

export interface ActionableErrorData {
	reason?: string;
	next?: string[];
	said?: boolean;
	[key: string]: unknown;
}

export class RpcError extends Error {
	readonly code: string;
	readonly data: unknown;
	readonly reason?: string;
	readonly next?: string[];
	constructor(code: string, message: string, data?: unknown) {
		super(message);
		this.code = code;
		this.data = data;
		this.name = "RpcError";
		if (data && typeof data === "object") {
			const d = data as ActionableErrorData;
			if (typeof d.reason === "string") this.reason = d.reason;
			if (Array.isArray(d.next))
				this.next = d.next.filter((x): x is string => typeof x === "string");
		}
	}
}

export function fail(code: string, message: string, data?: unknown): never {
	throw new RpcError(code, message, data);
}

/**
 * Fails with a stable `reason` code and optional `next` recovery commands
 * so CLI `--json` and MCP callers can react programmatically.
 */
export function failActionable(
	code: string,
	reason: string,
	message: string,
	next?: string[],
	extra?: Record<string, unknown>,
): never {
	throw new RpcError(code, message, {
		...extra,
		reason,
		...(next?.length ? { next } : {}),
	});
}

/**
 * Fails with a sentence written for the person. The HTTP error body carries
 * `said: true`, so an app can show `message` as it is; `code` stays the
 * stable field for programs.
 */
export function refuse(code: string, sentence: string): never {
	throw new RpcError(code, sentence, { said: true });
}
