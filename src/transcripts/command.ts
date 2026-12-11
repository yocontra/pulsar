/**
 * Shell commands as people read them, for every harness: normalized `CommandRun`
 * for Claude Bash, Codex exec_command / local_shell / code-mode scripts,
 * OpenCode, and pi/omp. Pure: no I/O, no DOM, never evaluates scripts.
 */

import { rec, trimStr as str } from "./shared.ts";

export interface ShellStep {
	cmd: string;
	cwd?: string;
}

export interface ScriptStep {
	call: string;
}

export type CommandStep = ShellStep | ScriptStep;

export interface CommandRun {
	steps: CommandStep[];
	description?: string;
	background?: boolean;
	script?: { code: string; lang: "typescript" };
}

/** A shell call's command line: `command`/`cmd`, a string or an argv array. */
export function shellCommand(input: unknown): string {
	const a = rec(input);
	const action = rec(a.action);
	const cmd = a.command ?? a.cmd ?? action.command;
	if (Array.isArray(cmd)) {
		const argv = cmd.map(String);
		if (argv.length === 3 && /sh$/.test(argv[0]!) && argv[1] === "-lc")
			return argv[2]!;
		return argv.join(" ");
	}
	return typeof cmd === "string" ? cmd : "";
}

/** A shell or script call as a `CommandRun`, or null when the call names no command. */
export function commandRun(name: string, input: unknown): CommandRun | null {
	if (typeof input === "string") {
		if (name !== "exec") return null;
		const steps = execCalls(input);
		if (!steps.some(isShell)) return null;
		return { steps, script: { code: input, lang: "typescript" } };
	}
	const a = rec(input);
	const cmd = shellCommand(input);
	if (!cmd.trim()) return null;
	const action = rec(a.action);
	const cwd =
		str(a.workdir) ??
		str(a.cwd) ??
		str(a.working_directory) ??
		str(action.working_directory);
	const description = str(a.description) ?? str(a.i) ?? str(a.justification);
	return {
		steps: [{ cmd, ...(cwd && { cwd }) }],
		...(description && { description }),
		...((a.run_in_background === true || a.async === true) && {
			background: true,
		}),
	};
}

export const isShell = (s: CommandStep): s is ShellStep => "cmd" in s;

const SCRIPT_MAX = 200_000;
const CALLS_MAX = 50;
type Consts = Map<string, string>;

const isQuote = (c: string | undefined) => c === '"' || c === "'" || c === "`";
const readIdent = (src: string, i: number) =>
	/^[A-Za-z_$][\w$]*/.exec(src.slice(i, i + 64))?.[0];

function skipComment(src: string, i: number): number | null {
	if (src[i] !== "/") return null;
	if (src[i + 1] === "/") {
		const nl = src.indexOf("\n", i);
		return nl < 0 ? src.length : nl + 1;
	}
	if (src[i + 1] === "*") {
		const end = src.indexOf("*/", i + 2);
		return end < 0 ? src.length : end + 2;
	}
	return null;
}

/**
 * Every `tools.exec_command(…)` call in a script, in source order, resolving
 * simple `const NAME = "…"` declarations and skipping comments/strings.
 */
export function execCalls(script: string): CommandStep[] {
	const src = script.slice(0, SCRIPT_MAX);
	const out: CommandStep[] = [];
	const consts: Consts = new Map();
	for (let i = 0; i < src.length && out.length < CALLS_MAX; ) {
		const afterComment = skipComment(src, i);
		if (afterComment !== null) {
			i = afterComment;
			continue;
		}
		const c = src[i]!;
		if (isQuote(c)) {
			const s = readString(src, i);
			if (!s) break;
			i = s.end;
			continue;
		}
		const word = !/[\w$.]/.test(src[i - 1] ?? "");
		const m = word
			? /^tools\s*\.\s*exec_command\s*\(/.exec(src.slice(i, i + 40))
			: null;
		if (m) {
			const args = i + m[0].length;
			const end = scanToDelimiter(src, args, src.length, ")", true);
			if (end < 0) break;
			out.push(
				callStep(src, args, end, consts) ?? { call: src.slice(i, end + 1) },
			);
			i = end + 1;
			continue;
		}
		const decl = word
			? /^const\s+([A-Za-z_$][\w$]*)\s*=\s*/.exec(src.slice(i, i + 80))
			: null;
		if (decl) {
			const at = i + decl[0].length;
			if (isQuote(src[at])) {
				const v = readString(src, at, consts);
				if (!v) break;
				const after = skipSpace(src, v.end);
				if (
					v.value !== null &&
					/^[;\n]|^$/.test(src[after] ?? "") &&
					!consts.has(decl[1]!)
				)
					consts.set(decl[1]!, v.value);
				i = v.end;
			} else i = at;
			continue;
		}
		i++;
	}
	return out;
}

function callStep(
	src: string,
	from: number,
	to: number,
	consts: Consts,
): ShellStep | null {
	let i = skipSpace(src, from);
	const c = src[i];
	if (isQuote(c)) {
		const s = readString(src, i, consts);
		if (!s || s.value === null) return null;
		i = skipSpace(src, s.end);
		return src[i] === ")" || src[i] === "," ? { cmd: s.value } : null;
	}
	if (c !== "{") {
		const id = readIdent(src, i);
		const value = id ? consts.get(id) : undefined;
		const next = id ? skipSpace(src, i + id.length) : -1;
		return value !== undefined && (src[next] === ")" || src[next] === ",")
			? { cmd: value }
			: null;
	}
	const fields = objectFields(src, i + 1, to, consts);
	const cmd = fields?.get("cmd") ?? fields?.get("command");
	if (typeof cmd !== "string") return null;
	const cwd = fields?.get("workdir") ?? fields?.get("cwd");
	return { cmd, ...(typeof cwd === "string" && cwd && { cwd }) };
}

function objectFields(
	src: string,
	from: number,
	limit: number,
	consts: Consts,
): Map<string, string | null> | null {
	const fields = new Map<string, string | null>();
	for (let i = from; i < limit; ) {
		i = skipSpace(src, i);
		if (src[i] === "}") return fields;
		let key: string;
		const q = src[i];
		if (q === '"' || q === "'") {
			const s = readString(src, i);
			if (!s || s.value === null) return null;
			key = s.value;
			i = s.end;
		} else {
			const id = readIdent(src, i);
			if (!id) return null;
			key = id;
			i += key.length;
		}
		i = skipSpace(src, i);
		if (src[i] === "," || src[i] === "}") {
			fields.set(key, consts.get(key) ?? null);
			if (src[i] === ",") i++;
			continue;
		}
		if (src[i] !== ":") return null;
		i = skipSpace(src, i + 1);
		let value: string | null = null;
		const id = readIdent(src, i);
		const afterId = id ? skipSpace(src, i + id.length) : -1;
		if (id && (src[afterId] === "," || src[afterId] === "}")) {
			value = consts.get(id) ?? null;
			i = afterId;
		} else if (isQuote(src[i])) {
			const s = readString(src, i, consts);
			if (!s) return null;
			value = s.value;
			i = skipSpace(src, s.end);
			if (src[i] !== "," && src[i] !== "}") {
				value = null;
				i = scanToDelimiter(src, i, limit, ",}", false);
				if (i < 0) return null;
			}
		} else {
			i = scanToDelimiter(src, i, limit, ",}", false);
			if (i < 0) return null;
		}
		fields.set(key, value);
		i = skipSpace(src, i);
		if (src[i] === ",") i++;
		else if (src[i] !== "}") return null;
	}
	return null;
}

function scanToDelimiter(
	src: string,
	from: number,
	limit: number,
	stops: string,
	withComments: boolean,
): number {
	for (let depth = 0, i = from; i < limit; ) {
		const c = src[i]!;
		if (isQuote(c)) {
			const s = readString(src, i);
			if (!s) return -1;
			i = s.end;
			continue;
		}
		if (withComments) {
			const after = skipComment(src, i);
			if (after !== null) {
				if (src[i + 1] === "/" && src.indexOf("\n", i) < 0) return -1;
				if (src[i + 1] === "*" && src.indexOf("*/", i + 2) < 0) return -1;
				i = after;
				continue;
			}
		}
		if (c === "(" || c === "[" || c === "{") depth++;
		else if (c === ")" || c === "]" || c === "}") {
			if (depth === 0) return stops.includes(c) ? i : -1;
			depth--;
		} else if (depth === 0 && stops.includes(c)) return i;
		i++;
	}
	return -1;
}

const skipSpace = (src: string, i: number) => {
	while (i < src.length && /\s/.test(src[i]!)) i++;
	return i;
};

function readString(
	src: string,
	at: number,
	consts?: Consts,
): { value: string | null; end: number } | null {
	const q = src[at]!;
	let out = "";
	let dynamic = false;
	for (let i = at + 1; i < src.length; ) {
		const c = src[i]!;
		if (c === q) return { value: dynamic ? null : out, end: i + 1 };
		if (c === "\n" && q !== "`") return null;
		if (c === "\\") {
			const e = escapeAt(src, i + 1);
			out += e.text;
			i = e.end;
			continue;
		}
		if (q === "`" && c === "$" && src[i + 1] === "{") {
			const ref = /^\$\{\s*([A-Za-z_$][\w$]*)\s*\}/.exec(src.slice(i, i + 72));
			const known = ref ? consts?.get(ref[1]!) : undefined;
			if (ref && known !== undefined) {
				out += known;
				i += ref[0].length;
				continue;
			}
			dynamic = true;
			let depth = 1;
			i += 2;
			while (i < src.length && depth > 0) {
				const d = src[i]!;
				if (isQuote(d)) {
					const s = readString(src, i);
					if (!s) return null;
					i = s.end;
					continue;
				}
				if (d === "{") depth++;
				else if (d === "}") depth--;
				i++;
			}
			continue;
		}
		out += c;
		i++;
	}
	return null;
}

const SIMPLE: Record<string, string> = {
	n: "\n",
	t: "\t",
	r: "\r",
	b: "\b",
	f: "\f",
	v: "\v",
	0: "\0",
};

function escapeAt(src: string, at: number): { text: string; end: number } {
	const c = src[at] ?? "";
	if (c in SIMPLE && !(c === "0" && /\d/.test(src[at + 1] ?? "")))
		return { text: SIMPLE[c]!, end: at + 1 };
	if (c === "\n") return { text: "", end: at + 1 };
	if (c === "x") {
		const h = /^[0-9a-fA-F]{2}/.exec(src.slice(at + 1, at + 3));
		if (h)
			return {
				text: String.fromCharCode(Number.parseInt(h[0], 16)),
				end: at + 3,
			};
	}
	if (c === "u") {
		const braced = /^\{([0-9a-fA-F]{1,6})\}/.exec(src.slice(at + 1, at + 10));
		const code =
			braced?.[1] ?? /^[0-9a-fA-F]{4}/.exec(src.slice(at + 1, at + 5))?.[0];
		if (code) {
			const n = Number.parseInt(code, 16);
			if (n <= 0x10ffff)
				return {
					text: String.fromCodePoint(n),
					end: at + 1 + (braced ? braced[0].length : 4),
				};
		}
	}
	return { text: c, end: at + 1 };
}

export interface ScriptResult {
	output: string;
	parts?: Array<{ output: string; exitCode?: number }>;
	wallMs?: number;
}

/** Codex code-mode output with exec_command results unwrapped. */
export function scriptResult(text: string): ScriptResult {
	const head =
		/^Script (?:completed|failed)[^\n]*\n(?:Wall time:? ([\d.]+) ?(ms|s)[^\n]*\n)?(?:Output:\n?)?/.exec(
			text,
		);
	const body = head ? text.slice(head[0].length).replace(/^\n/, "") : text;
	const res: ScriptResult = { output: body };
	if (head?.[1]) {
		const n = Number(head[1]);
		if (Number.isFinite(n))
			res.wallMs = Math.round(head[2] === "ms" ? n : n * 1000);
	}
	const parts: NonNullable<ScriptResult["parts"]> = [];
	const plain: string[] = [];
	for (const line of body.split("\n")) {
		const r = execResult(line);
		if (r) parts.push(r);
		else if (line.trim()) plain.push(line);
	}
	if (parts.length && !plain.length) {
		res.parts = parts;
		res.output = parts.map((p) => p.output.replace(/\n$/, "")).join("\n");
	}
	return res;
}

function execResult(
	line: string,
): { output: string; exitCode?: number } | null {
	const t = line.trim();
	if (!t.startsWith("{") || !t.includes('"output"')) return null;
	try {
		const j = rec(JSON.parse(t));
		if (
			typeof j.output !== "string" ||
			(!("chunk_id" in j) && !("exit_code" in j) && !("wall_time_seconds" in j))
		)
			return null;
		return {
			output: j.output,
			...(typeof j.exit_code === "number" && { exitCode: j.exit_code }),
		};
	} catch {
		return null;
	}
}

/** Formats a working directory relative to `project` or `~` for display. */
export function folderLabel(
	dir: string | undefined | null,
	project: string | undefined | null,
): { text: string; title: string } | null {
	if (!dir?.trim()) return null;
	const root = project?.replace(/\/+$/, "");
	let abs = dir.trim();
	if (!abs.startsWith("/") && !abs.startsWith("~") && root)
		abs = `${root}/${abs.replace(/^\.\/?/, "")}`;
	abs = abs.replace(/\/+$/, "") || "/";
	if (root) {
		if (abs === root)
			return { text: root.split("/").pop() || root, title: abs };
		if (abs.startsWith(`${root}/`))
			return { text: `${abs.slice(root.length + 1)}/`, title: abs };
	}
	const home = /^(\/Users\/[^/]+|\/home\/[^/]+|\/root)(?=\/|$)/.exec(abs);
	return home
		? { text: `~${abs.slice(home[0].length)}` || "~", title: abs }
		: { text: abs, title: abs };
}
