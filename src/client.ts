import { spawn } from "node:child_process";
import { once } from "node:events";
import { access, stat, writeFile } from "node:fs/promises";
import { connect, type Socket } from "node:net";
import { dirname } from "node:path";
import { fileURLToPath } from "node:url";
import { DaemonLock, serviceClaim } from "./daemon-lock.ts";
import { daemonRuntimeFlags, pulsarRuntime } from "./lazy.ts";
import {
	checkedSocketPath,
	currentCli,
	ensureDir,
	socketFileBase,
} from "./paths.ts";
import { type Frame, RpcError, readFrames, writeFrame } from "./rpc.ts";

type Pending = { resolve: (v: unknown) => void; reject: (e: Error) => void };

function tryConnect(path: string): Promise<Socket> {
	return new Promise((resolve, reject) => {
		const socket = connect(path);
		socket.once("connect", () => resolve(socket));
		socket.once("error", reject);
	});
}

async function cliEntry(): Promise<string> {
	const exists = (p: string) =>
		access(p).then(
			() => true,
			() => false,
		);
	const installed = currentCli();
	if (await exists(installed)) return installed;
	return bundledCliEntry();
}

export async function bundledCliEntry(): Promise<string> {
	const here = fileURLToPath(new URL(".", import.meta.url));
	const js = `${here}cli.js`;
	return await access(js).then(
		() => js,
		() => `${here}cli.ts`,
	);
}

async function spawnDaemon() {
	const runtime = pulsarRuntime();
	const child = spawn(
		runtime,
		[...daemonRuntimeFlags(runtime), await cliEntry(), "daemon"],
		{
			detached: true,
			stdio: "ignore",
			env: process.env,
		},
	);
	await once(child, "spawn");
	child.unref();
}

async function sleep(ms: number) {
	await new Promise((r) => setTimeout(r, ms));
}

export const SPAWN_GAP_MS = 3000;
let lastSpawn = 0;

export async function maySpawn(
	path: string,
	now = Date.now(),
): Promise<boolean> {
	if (now - lastSpawn < SPAWN_GAP_MS || deciding) return false;
	deciding = true;
	try {
		if (await new DaemonLock(path).heldByLive()) return false;
		if (await serviceClaim(path).heldByLive()) return false;
		const stamp = `${socketFileBase(path)}.spawn`;
		try {
			if (now - (await stat(stamp)).mtimeMs < SPAWN_GAP_MS) return false;
		} catch {}
		await ensureDir(dirname(stamp));
		await writeFile(stamp, "").catch(() => {});
		lastSpawn = now;
		return true;
	} finally {
		deciding = false;
	}
}
let deciding = false;

async function connectDaemon(
	autoStart = true,
	socketPath?: string,
): Promise<Socket> {
	const path = socketPath ?? (await checkedSocketPath());
	try {
		return await tryConnect(path);
	} catch (err) {
		if (!autoStart) throw err;
	}
	let spawned = false;
	let delay = 100;
	for (let waited = 0; waited < 6000; waited += delay) {
		// The gap after the last start can end while this waits.
		if (!spawned && (await maySpawn(path))) {
			spawned = true;
			waited = 0;
			await spawnDaemon();
		}
		await sleep(delay);
		delay = Math.min(delay * 1.5, 500);
		try {
			return await tryConnect(path);
		} catch {}
	}
	throw new Error(`Pulsar daemon did not start (socket ${path})`);
}

export class DaemonClient {
	private socket: Socket | null = null;
	private connecting: Promise<this> | null = null;
	private nextId = 1;
	private pending = new Map<number, Pending>();
	private listeners = new Map<string, Set<(data: unknown) => void>>();
	private closeHandlers = new Set<() => void>();

	connect(autoStart = true, socketPath?: string): Promise<this> {
		if (this.connecting) return this.connecting;
		const attempt = connectDaemon(autoStart, socketPath)
			.then((socket) => {
				if (this.connecting !== attempt) {
					socket.destroy();
					throw new Error("daemon connection closed");
				}
				this.attach(socket);
				return this;
			})
			.finally(() => {
				if (this.connecting === attempt) this.connecting = null;
			});
		this.connecting = attempt;
		return attempt;
	}

	private rejectPending() {
		for (const p of this.pending.values())
			p.reject(new Error("daemon connection closed"));
		this.pending.clear();
	}

	private attach(socket: Socket) {
		this.rejectPending();
		const old = this.socket;
		this.socket = socket;
		old?.destroy();
		readFrames(socket, (frame) => {
			if (this.socket === socket && !socket.writableEnded) this.onFrame(frame);
		});
		socket.on("close", () => {
			if (this.socket !== socket) return;
			this.socket = null;
			this.rejectPending();
			for (const h of this.closeHandlers) h();
		});
		socket.on("error", () => {});
	}

	get connected() {
		return (
			!!this.socket && !this.socket.destroyed && !this.socket.writableEnded
		);
	}

	private onFrame(frame: Frame) {
		if ("event" in frame) {
			for (const fn of this.listeners.get(frame.event) ?? []) fn(frame.data);
			return;
		}
		if ("method" in frame) return;
		const p = this.pending.get(frame.id);
		if (!p) return;
		this.pending.delete(frame.id);
		if ("error" in frame)
			p.reject(
				new RpcError(frame.error.code, frame.error.message, frame.error.data),
			);
		else if ("result" in frame) p.resolve(frame.result);
	}

	call<T>(method: string, params?: unknown, timeoutMs = 30_000): Promise<T> {
		const socket = this.socket;
		if (!socket || socket.destroyed || socket.writableEnded)
			return Promise.reject(new Error("not connected to the Pulsar daemon"));
		const id = this.nextId++;
		return new Promise<T>((resolve, reject) => {
			const timer =
				timeoutMs > 0
					? setTimeout(() => {
							this.pending.delete(id);
							reject(
								new Error(
									`Pulsar daemon did not answer ${method} in ${timeoutMs} ms`,
								),
							);
						}, timeoutMs)
					: null;
			this.pending.set(id, {
				resolve: (v) => {
					if (timer) clearTimeout(timer);
					resolve(v as T);
				},
				reject: (e) => {
					if (timer) clearTimeout(timer);
					reject(e);
				},
			});
			try {
				writeFrame(socket, { id, method, params });
			} catch (e) {
				if (timer) clearTimeout(timer);
				this.pending.delete(id);
				reject(e);
			}
		});
	}

	on(event: string, fn: (data: unknown) => void): void {
		let set = this.listeners.get(event);
		if (!set) {
			set = new Set();
			this.listeners.set(event, set);
		}
		set.add(fn);
	}

	off(event: string, fn: (data: unknown) => void): void {
		const set = this.listeners.get(event);
		if (!set) return;
		set.delete(fn);
		if (set.size === 0) this.listeners.delete(event);
	}

	onClose(fn: () => void): void {
		this.closeHandlers.add(fn);
	}

	offClose(fn: () => void): void {
		this.closeHandlers.delete(fn);
	}

	close() {
		this.connecting = null;
		this.rejectPending();
		this.socket?.end();
	}
}
