import { basename } from "node:path";
import type { HarnessIdent } from "./types.ts";

const exe = (args: string) =>
	basename(args.split(/\s+/)[0] ?? "").toLowerCase();

export function isOmpProcess(args: string): boolean {
	return /(^|\/)omp(\s|$)/.test(args) || args.includes("@oh-my-pi/");
}

export function ompWorkerKind(args: string): "shared" | "helper" | null {
	const [binary, command] = args.trim().split(/\s+/, 2);
	if (basename(binary ?? "") !== "omp" || !command?.startsWith("__omp_worker_"))
		return null;
	return command === "__omp_worker_daemon" ? "shared" : "helper";
}

export function isOmpHost(argv: string): boolean {
	return /oh-my-pi|(^|\/)omp(-[\w.-]+)?(\s|$)/.test(argv);
}

export const piIdent = {
	id: "pi",
	label: "pi",

	matchProcess(args: string) {
		if (isOmpProcess(args)) return false;
		return (
			args.includes("pi-coding-agent") ||
			/(^|\/)pi(\s|$)/.test(args.split(/\s+/).slice(0, 2).join(" "))
		);
	},

	extension: {
		isHost: (argv: string) => !isOmpHost(argv),
		idleEvents: ["agent_settled"],
	},
} satisfies HarnessIdent;

export const ompIdent = {
	id: "omp",
	label: "omp",

	matchProcess: isOmpProcess,

	cliArgs: true,

	extension: {
		isHost: isOmpHost,
		idleEvents: ["agent_settled", "agent_end"],
	},
} satisfies HarnessIdent;

export const cursorIdent = {
	id: "cursor",
	label: "Cursor",

	matchProcess(args: string) {
		return (
			exe(args) === "cursor-agent" ||
			exe(args) === "cursor" ||
			args.startsWith("/Applications/Cursor.app/Contents/")
		);
	},
} satisfies HarnessIdent;

export const vscodeIdent = {
	id: "vscode",
	label: "VS Code",

	matchProcess(args: string) {
		return (
			args.startsWith("/Applications/Visual Studio Code.app/Contents/") ||
			exe(args) === "code"
		);
	},
} satisfies HarnessIdent;
