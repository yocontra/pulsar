import { parseArgs } from "node:util";
import type { DaemonClient } from "../client.ts";
import { errStyle, style } from "../style.ts";
import { PROTOCOL_VERSION } from "../types.ts";
import { defined } from "../util.ts";
import { VERSION } from "../version.ts";

export { defined, style };

export function cliParse<
	const T extends Record<
		string,
		{ readonly type: "string" | "boolean"; readonly short?: string }
	>,
>(args: string[], options: T, allowPositionals = true, strict = true) {
	return parseArgs({ args, options, allowPositionals, strict }) as {
		values: {
			[K in keyof T]?: T[K]["type"] extends "string" ? string : boolean;
		};
		positionals: string[];
	};
}

const loadClient = async () => (await import("../client.ts")).DaemonClient;
export const loadFormat = () => import("../format.ts");

/** Run from a terminal, this is the operator. Run from an agent's shell, it is that agent. */
export async function sayHello(client: DaemonClient) {
	const { detectRegistration } = await import("../identity.ts");
	const registration = await detectRegistration("cli");
	await client.call("hello", {
		protocol: PROTOCOL_VERSION,
		version: VERSION,
		registration,
	});
	if (registration.meta?.acp !== "1") {
		const { identFor } = await import("../harnesses/ident.ts");
		await identFor(registration.harness)
			?.onSessionReady?.(registration)
			.catch(() => {});
	}
}

export async function operatorClient(autoStart = true) {
	const client = new (await loadClient())();
	await client.connect(autoStart);
	await sayHello(client);
	return client;
}

export async function withOperatorClient<T>(
	fn: (client: DaemonClient) => Promise<T>,
	autoStart = true,
): Promise<T> {
	const client = await operatorClient(autoStart);
	try {
		return await fn(client);
	} finally {
		client.close();
	}
}

/** Connects to a running daemon without starting one; null when none is running. */
export async function runningClient(): Promise<DaemonClient | null> {
	const client = new (await loadClient())();
	try {
		await client.connect(false);
	} catch {
		return null;
	}
	return client;
}

export function fail(message: string): never {
	process.stderr.write(`${errStyle.err("pulsar:")} ${message}\n`);
	process.exit(1);
}
