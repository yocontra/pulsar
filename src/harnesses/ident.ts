import { HARNESSES } from "../harness-catalog/catalog.ts";
import { type ProcessInfo, processTable } from "../processes.ts";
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

export async function findHarnessAncestor(
	pid: number,
	given?: Map<number, ProcessInfo>,
): Promise<{ harness: string; pid: number; host?: string } | null> {
	const table = given ?? (await processTable());
	let current = table.get(pid);
	let helper: { harness: string; pid: number } | null = null;
	let runtime: { harness: string; pid: number } | null = null;
	for (let depth = 0; current && depth < 16; depth++) {
		const parent = table.get(current.ppid);
		if (!parent || parent.pid <= 1) break;
		const found = identForProcess(parent.args);
		if (found && ompWorkerKind(parent.args) === "helper")
			helper ??= { harness: found.id, pid: parent.pid };
		else if (!runtime && found)
			runtime = { harness: found.id, pid: parent.pid };
		const host = editorHost(parent.args);
		if (host && runtime) return { ...runtime, host };
		current = parent;
	}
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
