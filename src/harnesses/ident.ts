import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { HARNESSES } from "../harness-catalog/catalog.ts";
import { stateDir } from "../paths.ts";
import {
	type ProcessInfo,
	processRow,
	processTable,
	ROW_READS_TABLE,
} from "../processes.ts";
import { writeFileAtomic } from "../util.ts";
import { antigravityIdent } from "./antigravity-ident.ts";
import { claudeIdent } from "./claude-ident.ts";
import { codexIdent } from "./codex-ident.ts";
import { opencodeIdent } from "./opencode-ident.ts";
import {
	cursorIdent,
	ompIdent,
	ompWorkerKind,
	piIdent,
	vscodeIdent,
} from "./simple-ident.ts";
import type { HarnessIdent } from "./types.ts";

const native = [
	antigravityIdent,
	claudeIdent,
	codexIdent,
	opencodeIdent,
	piIdent,
	ompIdent,
	cursorIdent,
	vscodeIdent,
];
export const IDENTS: readonly HarnessIdent[] = HARNESSES.map((h) => {
	const impl = native.find((i) => i.id === h.id);
	return {
		matchProcess: (args: string) =>
			args.split(/\s+/, 1)[0]?.split("/").pop() === h.bin,
		...impl,
		id: h.id,
		label: h.label,
	};
});

export const PSEUDO_HARNESSES = ["cli", "unknown"] as const;

export function harnessIds(): string[] {
	return [...IDENTS.map((d) => d.id), ...PSEUDO_HARNESSES];
}

export function identFor(id: string): HarnessIdent | null {
	return IDENTS.find((d) => d.id === id) ?? null;
}

export function identForProcess(args: string): HarnessIdent | null {
	return IDENTS.find((d) => d.matchProcess(args)) ?? null;
}

export function extensionHostFor(argv: string): HarnessIdent | null {
	return IDENTS.find((d) => d.extension?.isHost(argv)) ?? null;
}

const hostsFile = () => join(stateDir(), "harness-hosts.json");
const MAX_HOSTS = 64;
/** Agent PID, its parent PID, and its editor. The newest is last. */
type SavedHost = [pid: number, ppid: number, host: string | null];

async function savedHosts(): Promise<SavedHost[]> {
	try {
		const saved: unknown = JSON.parse(await readFile(hostsFile(), "utf8"));
		return Array.isArray(saved)
			? saved.filter((h): h is SavedHost => Array.isArray(h) && h.length === 3)
			: [];
	} catch {
		return [];
	}
}

/**
 * Finds the agent that runs `pid`, and the editor that runs the agent.
 *
 * Without `given`, it reads one parent at a time. The agent is always read from
 * `ps`. Only the editor above it, which does not change while the agent runs, is
 * saved for the next command. Windows reads one table for all parents.
 */
export async function findHarnessAncestor(
	pid: number,
	given?: Map<number, ProcessInfo>,
): Promise<{ harness: string; pid: number; host?: string } | null> {
	let table = given ?? (ROW_READS_TABLE ? await processTable() : undefined);
	const read = async (id: number) =>
		(table ? table.get(id) : await processRow(id)) ?? null;
	let current =
		!table && pid === process.pid
			? { pid, ppid: process.ppid, args: "" }
			: await read(pid);
	let helper: { harness: string; pid: number } | null = null;
	let runtime: { harness: string; pid: number } | null = null;
	let agent: ProcessInfo | null = null;
	const save = async (host: string | null) => {
		if (table || !agent) return;
		const { pid, ppid } = agent;
		const others = (await savedHosts()).filter((h) => h[0] !== pid);
		await writeFileAtomic(
			hostsFile(),
			JSON.stringify([...others.slice(1 - MAX_HOSTS), [pid, ppid, host]]),
			{ dirMode: 0o700 },
		).catch(() => {});
	};
	let complete = false;
	for (let depth = 0; current && depth < 16; depth++) {
		if (current.ppid <= 1) {
			complete = true;
			break;
		}
		let parent = await read(current.ppid);
		if (!parent && !table && depth === 0) {
			// This `ps` cannot select by ID.
			table = await processTable();
			parent = await read(current.ppid);
		}
		if (!parent) break;
		const found = identForProcess(parent.args);
		if (found && ompWorkerKind(parent.args) === "helper")
			helper ??= { harness: found.id, pid: parent.pid };
		else if (!runtime && found) {
			runtime = { harness: found.id, pid: parent.pid };
			agent = parent;
		}
		const host = editorHost(parent.args);
		if (host && runtime) {
			await save(host);
			return { ...runtime, host };
		}
		if (runtime && agent === parent && !table) {
			const { pid, ppid } = parent;
			const saved = (await savedHosts()).find(
				(h) => h[0] === pid && h[1] === ppid,
			);
			if (saved)
				return typeof saved[2] === "string"
					? { ...runtime, host: saved[2] }
					: runtime;
		}
		current = parent;
	}
	if (complete) await save(null);
	return runtime ?? helper;
}

function editorHost(args: string): string | undefined {
	if (args.startsWith("/Applications/Cursor.app/Contents/")) return "cursor";
	if (args.startsWith("/Applications/Visual Studio Code.app/Contents/"))
		return "vscode";
	if (args.startsWith("/Applications/Antigravity IDE.app/Contents/"))
		return "antigravity";
	return undefined;
}
