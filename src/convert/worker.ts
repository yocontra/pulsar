import { spawn } from "node:child_process";
import { convertSession } from "./index.ts";

export type ConvertOptions = Parameters<typeof convertSession>[0];
export type Conversion = Awaited<ReturnType<typeof convertSession>>;

const TIMEOUT_MS = 120_000;

/** `pulsar worker convert`: options on stdin, the result on stdout. */
export async function runConvertWorker(): Promise<void> {
	const chunks: Buffer[] = [];
	for await (const c of process.stdin) chunks.push(c as Buffer);
	const opts = JSON.parse(Buffer.concat(chunks).toString("utf8"));
	const out = await convertSession(opts).catch((e: unknown) => ({
		error: e instanceof Error ? e.message : String(e),
	}));
	process.stdout.write(JSON.stringify(out));
}

/**
 * Converts in another process: a long conversation takes seconds of CPU, and
 * the service must answer its other clients in that time.
 */
export function convertInWorker(opts: ConvertOptions): Promise<Conversion> {
	return new Promise((resolve, reject) => {
		const child = spawn(
			process.execPath,
			[process.argv[1]!, "worker", "convert"],
			{ stdio: ["pipe", "pipe", "ignore"], timeout: TIMEOUT_MS },
		);
		let out = "";
		child.stdout.setEncoding("utf8").on("data", (c: string) => {
			out += c;
		});
		child.on("error", reject);
		child.on("close", () => {
			try {
				const r = JSON.parse(out);
				if (r.error) reject(new Error(r.error));
				else resolve(r);
			} catch {
				reject(new Error("The converter stopped before it was done"));
			}
		});
		child.stdin.on("error", () => {});
		child.stdin.end(JSON.stringify(opts));
	});
}
