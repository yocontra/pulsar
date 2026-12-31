import type { ClientConnection } from "@agentclientprotocol/sdk";
import { withEnv, withTempDir } from "./helpers.ts";

export function withSubagentEnv<T>(
	prefix: string,
	makeVars: (dir: string) => Record<string, string | undefined>,
	fn: (dir: string) => Promise<T> | T,
): Promise<T> {
	return withTempDir(prefix, (dir) => withEnv(makeVars(dir), () => fn(dir)));
}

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
