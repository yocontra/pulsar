import { access } from "node:fs/promises";
import { connect, type Socket } from "node:net";
import { homedir } from "node:os";
import { join } from "node:path";
import { lazyCrypto } from "../lazy.ts";

/**
 * A minimal client for the Codex app-server daemon: JSON-RPC 2.0 in
 * WebSocket text frames over its unix control socket (the transport
 * `codex queue` uses). Enough for one short request/response exchange.
 */

export function codexHome(): string {
	return process.env.CODEX_HOME || join(homedir(), ".codex");
}

export function codexControlSocket(): string {
	return join(codexHome(), "app-server-control", "app-server-control.sock");
}

/** Whether the app-server's control socket exists (checked without blocking). */
export async function codexControlReady(): Promise<boolean> {
	const path = codexControlSocket();
	const ok = await access(path).then(
		() => true,
		() => false,
	);
	known.set(path, { at: Date.now(), ok });
	return ok;
}

const known = new Map<string, { at: number; ok: boolean }>();

/**
 * The last answer of `codexControlReady`, for `canInterrupt` (it runs for
 * every row shown): a missing or stale one is refreshed in the background,
 * and the row offers Stop once the socket is seen.
 */
export function codexControlAvailable(): boolean {
	const hit = known.get(codexControlSocket());
	if (!hit || Date.now() - hit.at > 5000) {
		known.set(codexControlSocket(), { at: Date.now(), ok: hit?.ok ?? false });
		void codexControlReady();
	}
	return hit?.ok ?? false;
}

export class CodexRpcError extends Error {
	readonly code: number;
	constructor(code: number, message: string) {
		super(message);
		this.code = code;
	}
}

/** One text frame, masked (clients must mask). */
export function frame(text: string): Buffer {
	const data = Buffer.from(text);
	const n = data.length;
	const head =
		n < 126
			? Buffer.from([0x81, 0x80 | n])
			: n < 65536
				? Buffer.from([0x81, 0x80 | 126, n >> 8, n & 0xff])
				: Buffer.concat([
						Buffer.from([0x81, 0x80 | 127]),
						(() => {
							const b = Buffer.alloc(8);
							b.writeBigUInt64BE(BigInt(n));
							return b;
						})(),
					]);
	const mask = lazyCrypto().randomBytes(4);
	const body = Buffer.alloc(n);
	for (let i = 0; i < n; i++) body[i] = data[i]! ^ mask[i % 4]!;
	return Buffer.concat([head, mask, body]);
}

/** The upgrade request for the control socket. */
export function handshake(): string {
	return (
		"GET / HTTP/1.1\r\nHost: localhost\r\nUpgrade: websocket\r\nConnection: Upgrade\r\n" +
		`Sec-WebSocket-Key: ${lazyCrypto().randomBytes(16).toString("base64")}\r\nSec-WebSocket-Version: 13\r\n\r\n`
	);
}

/** The complete text frames at the start of `buf` (server frames are unmasked), and the rest. */
export function takeFrames(buf: Buffer): { texts: string[]; rest: Buffer } {
	const texts: string[] = [];
	for (;;) {
		if (buf.length < 2) break;
		const op = buf[0]! & 0x0f;
		let n = buf[1]! & 0x7f;
		let off = 2;
		if (n === 126) {
			if (buf.length < 4) break;
			n = buf.readUInt16BE(2);
			off = 4;
		} else if (n === 127) {
			if (buf.length < 10) break;
			n = Number(buf.readBigUInt64BE(2));
			off = 10;
		}
		if (buf.length < off + n) break;
		if (op === 1) texts.push(buf.subarray(off, off + n).toString());
		buf = buf.subarray(off + n);
	}
	return { texts, rest: buf };
}

class PooledCodexClient {
	private readonly key: string;
	private readonly sock: Socket;
	private buf: Buffer = Buffer.alloc(0);
	private upgraded = false;
	private nextId = 1;
	private readonly pending = new Map<
		number,
		{ resolve: (v: unknown) => void; reject: (e: Error) => void }
	>();
	private idleTimer: NodeJS.Timeout | null = null;
	private closedError: Error | null = null;
	readonly ready: Promise<void>;
	private onUpgrade: (() => void) | null = null;

	constructor(
		key: string,
		path: string,
		experimental: boolean,
		connectTimeoutMs: number,
	) {
		this.key = key;
		const sock = connect(path);
		this.sock = sock;
		const opened = new Promise<void>((resolve) => {
			this.onUpgrade = resolve;
		});
		const timer = setTimeout(() => {
			this.fail(new Error("codex app-server timed out"));
		}, connectTimeoutMs);
		this.sock.on("error", (e) => this.fail(e));
		this.sock.on("close", () =>
			this.fail(new Error("codex app-server closed")),
		);
		this.sock.on("data", (chunk) => {
			this.buf = Buffer.concat([this.buf, chunk]);
			if (!this.upgraded) {
				const end = this.buf.indexOf("\r\n\r\n");
				if (end < 0) return;
				const head = this.buf.subarray(0, end).toString();
				if (!/^HTTP\/1\.1 101/.test(head)) {
					this.fail(
						new Error(`codex app-server refused: ${head.split("\r\n")[0]}`),
					);
					return;
				}
				this.upgraded = true;
				this.buf = this.buf.subarray(end + 4);
				this.onUpgrade?.();
				this.onUpgrade = null;
			}
			const { texts, rest } = takeFrames(this.buf);
			this.buf = rest;
			for (const payload of texts) {
				try {
					const msg = JSON.parse(payload) as Record<string, unknown>;
					if (!("id" in msg) || "method" in msg) continue;
					const entry = this.pending.get(Number(msg.id));
					if (!entry) continue;
					this.pending.delete(Number(msg.id));
					this.updateIdle();
					const err = msg.error as
						| { code?: number; message?: string }
						| undefined;
					if (err)
						entry.reject(
							new CodexRpcError(err.code ?? 0, err.message ?? "error"),
						);
					else entry.resolve(msg.result);
				} catch {}
			}
		});
		this.ready = (async () => {
			try {
				sock.write(handshake());
				await opened;
				await this.sendRequest(
					0,
					"initialize",
					{
						clientInfo: { name: "pulsar", version: "1" },
						// Experimental methods (thread/settings/update) need the opt-in.
						...(experimental && { capabilities: { experimentalApi: true } }),
					},
					connectTimeoutMs,
				);
				sock.write(
					frame(JSON.stringify({ jsonrpc: "2.0", method: "initialized" })),
				);
			} finally {
				clearTimeout(timer);
			}
		})();
		this.ready.catch(() => {});
	}

	get isClosed(): boolean {
		return this.closedError !== null || this.sock.destroyed;
	}

	private fail(err: Error) {
		if (this.closedError) return;
		this.closedError = err;
		if (pool.get(this.key) === this) pool.delete(this.key);
		if (this.idleTimer) {
			clearTimeout(this.idleTimer);
			this.idleTimer = null;
		}
		this.onUpgrade = null;
		for (const entry of this.pending.values()) entry.reject(err);
		this.pending.clear();
		this.sock.destroy();
	}

	private updateIdle() {
		if (this.pending.size > 0 || this.isClosed) {
			if (this.idleTimer) {
				clearTimeout(this.idleTimer);
				this.idleTimer = null;
			}
			this.sock.ref();
			return;
		}
		this.sock.unref();
		this.idleTimer ??= setTimeout(() => this.close(), 15_000);
		this.idleTimer.unref();
	}

	close() {
		this.fail(new Error("codex app-server closed"));
	}

	private sendRequest(
		id: number,
		method: string,
		params: unknown,
		timeoutMs: number,
	): Promise<unknown> {
		if (this.closedError) return Promise.reject(this.closedError);
		this.sock.ref();
		if (this.idleTimer) {
			clearTimeout(this.idleTimer);
			this.idleTimer = null;
		}
		return new Promise<unknown>((resolve, reject) => {
			const timer = setTimeout(() => {
				this.pending.delete(id);
				const err = new Error("codex app-server timed out");
				this.fail(err);
				reject(err);
			}, timeoutMs);
			this.pending.set(id, {
				resolve: (v) => {
					clearTimeout(timer);
					resolve(v);
				},
				reject: (e) => {
					clearTimeout(timer);
					reject(e);
				},
			});
			this.sock.write(
				frame(JSON.stringify({ jsonrpc: "2.0", id, method, params })),
			);
		});
	}

	async request(
		method: string,
		params: unknown,
		timeoutMs: number,
	): Promise<unknown> {
		await this.ready;
		if (this.closedError) throw this.closedError;
		const id = this.nextId++;
		return this.sendRequest(id, method, params, timeoutMs);
	}
}

const pool = new Map<string, PooledCodexClient>();

function acquireClient(
	path: string,
	experimental: boolean,
	timeoutMs: number,
): { client: PooledCodexClient; reused: boolean } {
	const key = `${path}\0${experimental ? "1" : "0"}`;
	const existing = pool.get(key);
	if (existing && !existing.isClosed) return { client: existing, reused: true };
	const client = new PooledCodexClient(key, path, experimental, timeoutMs);
	pool.set(key, client);
	return { client, reused: false };
}

/**
 * Runs `calls` in order over a pooled WebSocket client to the Codex
 * app-server control socket (reconnecting once if an idle pooled socket closed).
 */
export async function codexRpc(
	calls: Array<[method: string, params: unknown]>,
	opts: { socket?: string; timeoutMs?: number; experimental?: boolean } = {},
): Promise<unknown[]> {
	const path = opts.socket ?? codexControlSocket();
	const timeout = opts.timeoutMs ?? 5000;
	const experimental = Boolean(opts.experimental);
	let { client, reused } = acquireClient(path, experimental, timeout);
	try {
		await client.ready;
	} catch (e) {
		if (!reused) throw e;
		({ client } = acquireClient(path, experimental, timeout));
		await client.ready;
	}
	const out: unknown[] = [];
	for (const [method, params] of calls) {
		out.push(await client.request(method, params, timeout));
	}
	return out;
}
