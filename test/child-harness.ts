import type { ClientConnection } from "@agentclientprotocol/sdk";
import type { DaemonClient } from "../src/client.ts";
import type { DaemonOptions } from "../src/daemon.ts";
import type { Registration } from "../src/types.ts";
import {
	agentClient,
	operator,
	registration,
	withDaemon,
	withEnv,
	withTempDir,
} from "./helpers.ts";

/** Runs `fn` inside a temp directory with automatic env var save/restore. */
export function withSubagentEnv<T>(
	prefix: string,
	makeVars: (dir: string) => Record<string, string | undefined>,
	fn: (dir: string) => Promise<T> | T,
): Promise<T> {
	return withTempDir(prefix, (dir) => withEnv(makeVars(dir), () => fn(dir)));
}

/** Creates a mock ACP `ClientConnection` capturing agent requests (`calls`). */
export function createAcpMockClient(
	handlers: {
		onRequest?: (
			method: string,
			params: Record<string, unknown>,
		) => Promise<unknown> | unknown;
	} = {},
) {
	const calls: Array<{ method: string; sessionId: string }> = [];
	const connection = {
		agent: {
			request: async (method: string, params: Record<string, unknown>) => {
				calls.push({
					method,
					sessionId: String(params.sessionId ?? ""),
				});
				if (handlers.onRequest) return handlers.onRequest(method, params);
				return {};
			},
		},
	} as unknown as ClientConnection;
	return { connection, calls };
}

/** Runs `fn` against an isolated daemon with convenient client tracking and cleanup. */
export async function withChildDaemon<T>(
	optsOrFn:
		| DaemonOptions
		| ((ctx: {
				daemon: Awaited<
					ReturnType<typeof import("./helpers.ts").startDaemon>
				>["daemon"];
				home: string;
				connectAgent: (
					reg?: Partial<Registration>,
				) => ReturnType<typeof agentClient>;
				connectOperator: () => Promise<DaemonClient>;
				track: <C extends { close(): void }>(client: C) => C;
		  }) => Promise<T>),
	maybeFn?: (ctx: {
		daemon: Awaited<
			ReturnType<typeof import("./helpers.ts").startDaemon>
		>["daemon"];
		home: string;
		connectAgent: (
			reg?: Partial<Registration>,
		) => ReturnType<typeof agentClient>;
		connectOperator: () => Promise<DaemonClient>;
		track: <C extends { close(): void }>(client: C) => C;
	}) => Promise<T>,
): Promise<T> {
	const opts = typeof optsOrFn === "function" ? {} : optsOrFn;
	const fn = typeof optsOrFn === "function" ? optsOrFn : maybeFn!;
	return withDaemon(opts, async ({ daemon, home }) => {
		const clients: Array<{ close(): void }> = [];
		const track = <C extends { close(): void }>(client: C): C => {
			clients.push(client);
			return client;
		};
		try {
			return await fn({
				daemon,
				home,
				track,
				connectAgent: async (reg = {}) => {
					const a = await agentClient(registration(reg));
					track(a.client);
					return a;
				},
				connectOperator: async () => track(await operator()),
			});
		} finally {
			for (const c of clients.splice(0).reverse()) c.close();
		}
	});
}
