import { open, stat } from "node:fs/promises";
import { join } from "node:path";
import type { Agent } from "../types.ts";
import { codexHome } from "./codex-rpc.ts";
import type { HarnessName } from "./types.ts";

const MAX_NAMES = 5000;
const CHUNK = 256 * 1024;

export class CodexNameIndex {
	private names = new Map<string, string>();
	private offset = 0;
	private reading?: Promise<void>;
	private decoder = new TextDecoder();
	private rest = "";
	private ino = -1;
	private readonly file: () => string;

	constructor(file: () => string) {
		this.file = file;
	}

	refresh(): Promise<void> {
		this.reading ??= this.readAppended().finally(() => {
			this.reading = undefined;
		});
		return this.reading;
	}

	private reset(ino: number) {
		this.names.clear();
		this.offset = 0;
		this.rest = "";
		this.decoder = new TextDecoder();
		this.ino = ino;
	}

	private async readAppended() {
		const path = this.file();
		let st: Awaited<ReturnType<typeof stat>>;
		try {
			st = await stat(path);
		} catch (error) {
			if ((error as NodeJS.ErrnoException).code === "ENOENT" && this.ino !== -1)
				this.reset(-1);
			return;
		}
		if (st.ino !== this.ino || st.size < this.offset) this.reset(st.ino);
		if (st.size === this.offset) return;
		const fh = await open(path, "r");
		try {
			while (this.offset < st.size) {
				const buf = Buffer.alloc(Math.min(CHUNK, st.size - this.offset));
				const { bytesRead } = await fh.read(buf, 0, buf.length, this.offset);
				if (bytesRead === 0) break;
				this.offset += bytesRead;
				this.take(
					this.decoder.decode(buf.subarray(0, bytesRead), { stream: true }),
				);
			}
		} finally {
			await fh.close();
		}
	}

	private take(text: string) {
		const lines = (this.rest + text).split("\n");
		this.rest = lines.pop() ?? "";
		for (const line of lines) {
			if (!line.trim()) continue;
			try {
				const row = JSON.parse(line) as { id?: unknown; thread_name?: unknown };
				if (typeof row.id !== "string" || typeof row.thread_name !== "string")
					continue;
				this.names.delete(row.id);
				this.names.set(row.id, row.thread_name);
				if (this.names.size > MAX_NAMES)
					this.names.delete(this.names.keys().next().value as string);
			} catch {}
		}
	}

	matches(terms: string[]) {
		return Array.from(this.names, ([id, name]) => ({ id, name }))
			.reverse()
			.filter((row) => terms.every((t) => row.name.toLowerCase().includes(t)))
			.slice(0, 30);
	}

	get(threadId: string): string | undefined {
		return this.names.get(threadId);
	}
}

const index = new CodexNameIndex(() =>
	join(codexHome(), "session_index.jsonl"),
);

export async function searchCodexNames(terms: string[]) {
	await index.refresh();
	return index.matches(terms);
}
export async function codexNames(
	agents: Agent[],
	from: CodexNameIndex = index,
	threads?: ReadonlyMap<string, { name?: string }>,
): Promise<HarnessName[]> {
	await from.refresh();
	const out: HarnessName[] = [];
	for (const agent of agents) {
		const name = agent.sessionId
			? threads?.get(agent.sessionId)?.name || from.get(agent.sessionId)
			: undefined;
		if (name?.trim()) out.push({ agent, name, source: "user" });
	}
	return out;
}
