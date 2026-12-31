import { basename } from "node:path";
import type { HarnessIdent } from "./types.ts";

const exe = (args: string) =>
	basename(args.split(/\s+/)[0] ?? "").toLowerCase();

const RUNTIME = /^(node|bun|deno|env|sh|bash|dash|zsh)$/;
const VALUE_OPTION =
	/^(-r|--require|--import|--loader|--experimental-loader|--conditions|-C)$/;
const program = (path: string) =>
	basename(path)
		.toLowerCase()
		.replace(/\.exe$/, "");

/** The executable, and the script that a runtime starts. Other arguments are
 * data: a shell command or a prompt can name any folder. */
function programs(args: string): string[] {
	const [binary = "", ...rest] = [
		...args.trim().matchAll(/"([^"]*)"|(\S+)/g),
	].map((m) => (m[1] ?? m[2]!).replaceAll("\\", "/"));
	if (!RUNTIME.test(program(binary))) return [binary];
	for (let i = 0; i < rest.length; i++) {
		const arg = rest[i]!;
		if (VALUE_OPTION.test(arg)) i++;
		// The text after `-c` or `-e` is code, not a script path.
		else if (/^(-[a-z]*[ce]|--eval|-p|--print)$/.test(arg)) break;
		else if (!arg.startsWith("-") && arg !== "run") return [binary, arg];
	}
	return [binary];
}

export function isOmpProcess(args: string): boolean {
	return programs(args).some(
		(path) => program(path) === "omp" || path.includes("@oh-my-pi/"),
	);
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
		return programs(args).some(
			(path) => program(path) === "pi" || path.includes("pi-coding-agent"),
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
