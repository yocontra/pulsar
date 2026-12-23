import { parseArgs } from "node:util";
import type { DaemonClient } from "../client.ts";
import { errStyle, style } from "../style.ts";
import { PROTOCOL_VERSION } from "../types.ts";
import { defined } from "../util.ts";
import { VERSION } from "../version.ts";
import { usageText } from "./usage.ts";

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

export async function runningClient(): Promise<DaemonClient | null> {
	const client = new (await loadClient())();
	try {
		await client.connect(false);
	} catch {
		return null;
	}
	return client;
}

export const STR = { type: "string" } as const;
export const BOOL = { type: "boolean" } as const;

export function outJson(raw: unknown, json: boolean | undefined, text: string) {
	console.log(json ? JSON.stringify(raw, null, 2) : text);
}

export async function runCliSub<
	const T extends Record<
		string,
		{ readonly type: "string" | "boolean"; readonly short?: string }
	>,
>(
	args: string[],
	opts: T,
	command: string,
	fn: (ctx: {
		client: DaemonClient;
		fmt: Awaited<ReturnType<typeof loadFormat>>;
		values: {
			[K in keyof T]?: T[K]["type"] extends "string" ? string : boolean;
		};
		positionals: string[];
		sub: string;
		print: (raw: unknown, text: string) => void;
	}) => Promise<void>,
) {
	const { values, positionals } = cliParse(args, {
		...opts,
		json: BOOL,
		help: { type: "boolean", short: "h" },
	});
	if (values.help) return console.log(usageText(command));
	const sub = positionals[0] ?? "list";
	await withOperatorClient(async (client) => {
		const fmt = await loadFormat();
		const print = (raw: unknown, text: string) =>
			outJson(raw, values.json as boolean | undefined, text);
		await fn({ client, fmt, values: values as never, positionals, sub, print });
	});
}

export function fail(message: string): never {
	process.stderr.write(`${errStyle.err("pulsar:")} ${message}\n`);
	process.exit(1);
}

export function failUsage(command: string, message?: string): never {
	const head = message ? `${errStyle.err("pulsar:")} ${message}\n` : "";
	process.stderr.write(`${head}${usageText(command)}\n`);
	process.exit(1);
}
