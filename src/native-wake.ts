import { fork } from "node:child_process";
import { DaemonClient } from "./client.ts";
import {
	antigravityBinding,
	type NativeBinding,
	serveAntigravityWake,
} from "./harnesses/antigravity-wake.ts";
import type { PublicAgent } from "./types.ts";

function safeDisconnect() {
	if (process.connected) {
		try {
			process.disconnect();
		} catch {}
	}
}

function detachWorker(worker: ReturnType<typeof fork>) {
	if (worker.connected) {
		try {
			worker.disconnect();
		} catch {}
	}
	const channel = worker.channel as { unref?: () => void } | undefined;
	if (typeof channel?.unref === "function") channel.unref();
	worker.unref();
}

/** Only the session that owns a native host connection starts a wake worker. */
export async function startNativeWake(
	harness: string,
	sessionId: string | null,
	existing?: NativeBinding,
	waitReady = false,
): Promise<boolean> {
	if (
		harness !== "antigravity" ||
		!sessionId ||
		!process.env.ANTIGRAVITY_LS_ADDRESS
	)
		return false;
	const binding = existing ?? (await antigravityBinding(sessionId));
	if (
		!binding ||
		binding.sessionId !== sessionId ||
		(binding.rootSessionId &&
			process.env.ANTIGRAVITY_CONVERSATION_ID !== sessionId)
	)
		return false;
	const expectedId = binding.rootSessionId
		? `${harness}:${binding.rootSessionId}/sub:${sessionId}`
		: `${harness}:${sessionId}`;
	const client = new DaemonClient();
	try {
		await client.connect(false);
		const agents = await client.call<PublicAgent[]>(
			"list",
			{ selector: expectedId },
			500,
		);
		if (
			agents.some(
				(a) =>
					a.id === expectedId &&
					(binding.rootSessionId
						? a.capabilities?.wake === true
						: a.capabilities?.childWake === true),
			)
		)
			return true;
	} catch {
		/* The worker can reconnect to a restarting daemon. */
	} finally {
		client.close();
	}
	const worker = fork(process.argv[1]!, ["worker", "native-wake"], {
		detached: true,
		stdio: ["ignore", "ignore", "ignore", "ipc"],
		execArgv: [],
	});
	worker.on("error", () => {});
	if (!waitReady) {
		const sent = await new Promise<boolean>((resolve) =>
			worker.send({ harness, binding, waitReady: false }, (err) =>
				resolve(!err),
			),
		);
		detachWorker(worker);
		return sent;
	}
	let settled = false;
	const connected = await new Promise<boolean>((resolve) => {
		const timer = setTimeout(() => finish(false), 3_000);
		timer.unref();
		const onErr = () => finish(false);
		const onExit = () => finish(false);
		const onMsg = (msg: unknown) => {
			const ok =
				msg !== null &&
				typeof msg === "object" &&
				(msg as { ok?: unknown }).ok === true;
			finish(ok);
		};
		const finish = (ok: boolean) => {
			if (settled) return;
			settled = true;
			clearTimeout(timer);
			worker.off("error", onErr);
			worker.off("exit", onExit);
			worker.off("message", onMsg);
			resolve(ok);
		};
		worker.once("error", onErr);
		worker.once("exit", onExit);
		worker.once("message", onMsg);
		worker.send({ harness, binding, waitReady: true }, (err) => {
			if (err) finish(false);
		});
	});
	detachWorker(worker);
	return connected;
}

export async function runNativeWakeWorker(): Promise<void> {
	const packet = await new Promise<{
		harness: string;
		binding: NativeBinding;
		waitReady?: boolean;
	}>((resolve, reject) => {
		const timer = setTimeout(() => {
			cleanup();
			reject(new Error("Native wake packet timeout."));
		}, 5_000);
		timer.unref();
		const onMsg = (msg: {
			harness: string;
			binding: NativeBinding;
			waitReady?: boolean;
		}) => {
			cleanup();
			resolve(msg);
		};
		const onDisc = () => {
			cleanup();
			reject(new Error("Native wake session closed."));
		};
		const cleanup = () => {
			clearTimeout(timer);
			process.off("message", onMsg);
			process.off("disconnect", onDisc);
		};
		process.once("message", onMsg);
		process.once("disconnect", onDisc);
	});
	if (packet?.harness !== "antigravity" || !packet.binding) {
		safeDisconnect();
		return;
	}
	if (!packet.waitReady) {
		safeDisconnect();
		await serveAntigravityWake(packet.binding);
		return;
	}
	await serveAntigravityWake(packet.binding, (ok, error) => {
		if (process.connected) {
			try {
				process.send?.({ ok, ...(error ? { error } : {}) });
			} catch {}
		}
		safeDisconnect();
	});
}
