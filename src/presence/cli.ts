import type { DaemonClient } from "../client.ts";
import { errStyle } from "../style.ts";

const CALL_TIMEOUT_MS = 4 * 60_000;

export async function callConfirmed<T>(
	client: DaemonClient,
	method: string,
	params: Record<string, unknown>,
	out: (line: string) => void = (l) => process.stderr.write(`${l}\n`),
): Promise<T> {
	let stopTyping: (() => void) | null = null;
	client.on("presence", (data) => {
		const d = data as { action?: string; methods?: string[]; ticket?: string };
		const where = (d.methods ?? []).join(" or ");
		const action = d.action ?? method;
		out(
			`${errStyle.warn("pulsar:")} waiting for you to confirm ${errStyle.bold(`"${action}"`)}${where ? ` ${errStyle.dim(`(${where})`)}` : ""}…`,
		);
		if (d.ticket) stopTyping = typeWord(d.ticket, out);
	});
	try {
		return await client.call<T>(
			method,
			{ ...params, pid: process.pid },
			CALL_TIMEOUT_MS,
		);
	} finally {
		(stopTyping as (() => void) | null)?.();
	}
}

function typeWord(ticket: string, out: (line: string) => void): () => void {
	if (!process.stdin.isTTY) {
		out("pulsar: run this in your own terminal to type the word.");
		return () => {};
	}
	const ac = new AbortController();
	void readWord(ticket, out, ac.signal);
	return () => ac.abort();
}

async function readWord(
	ticket: string,
	out: (line: string) => void,
	signal: AbortSignal,
) {
	const { createInterface } = await import("node:readline/promises");
	const { DaemonClient } = await import("../client.ts");
	const { PROTOCOL_VERSION } = await import("../types.ts");
	const rl = createInterface({ input: process.stdin, output: process.stderr });
	const second = new DaemonClient();
	signal.addEventListener("abort", () => {
		rl.close();
		second.close();
	});
	try {
		await second.connect(false);
		await second.call("hello", {
			protocol: PROTOCOL_VERSION,
			registration: { role: "cli" },
		});
		for (let i = 0; i < 3; i++) {
			const word = await rl.question("Word: ", { signal });
			const r = await second.call<{ ok: boolean }>("presence.word", {
				ticket,
				word,
			});
			if (r.ok) return;
			out("That's not the word.");
		}
	} catch (e) {
		if (!signal.aborted) out(`pulsar: ${(e as Error).message}`);
	} finally {
		rl.close();
		second.close();
	}
}
