import { rec, trimStr as str } from "./shared.ts";

export interface ShellStep {
	cmd: string;
	cwd?: string;
}

export interface ScriptStep {
	call: string;
}

/** A call of another tool. Computed values stay as `${source}` text. */
export interface ToolStep {
	tool: string;
	input: unknown;
	computed?: boolean;
}

export type CommandStep = ShellStep | ToolStep | ScriptStep;

export interface CommandRun {
	steps: CommandStep[];
	wrapped?: boolean;
	description?: string;
	background?: boolean;
	script?: { code: string; lang: "typescript" };
}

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

export function commandRun(name: string, input: unknown): CommandRun | null {
	const wrapped = wrappedCommand(input);
	if (wrapped) return { steps: [wrapped], wrapped: true };
	const code = scriptSource(name, input);
	if (code !== null) {
		const steps = execCalls(code);
		return steps.some((s) => isShell(s) || isTool(s))
			? { steps, script: { code, lang: "typescript" } }
			: null;
	}
	if (typeof input === "string") return null;
	const a = rec(input);
	const cmd = shellCommand(input);
	if (!cmd.trim()) return null;
	const cwd =
		str(a.workdir) ??
		str(a.cwd) ??
		str(a.working_directory) ??
		str(rec(a.action).working_directory);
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
export const isTool = (s: CommandStep): s is ToolStep => "tool" in s;

/** The JavaScript of a code mode call: Codex `exec`, or an `eval` or `js` cell. */
function scriptSource(name: string, input: unknown): string | null {
	if (typeof input === "string") return name === "exec" ? input : null;
	const a = rec(input);
	const code = str(a.code);
	if (!code || !/(?:^|_)(?:eval|js|javascript)$/i.test(name)) return null;
	return !a.language || JS.test(String(a.language)) ? code : null;
}

/** The tools that a script calls, for the views that read one call at a time. */
export function scriptTools(name: string, input: unknown): ToolStep[] {
	const code = scriptSource(name, input);
	return code === null ? [] : execCalls(code).filter(isTool);
}

/** The call of a script that does nothing but make it and print its result. */
export function soleTool(name: string, input: unknown): ToolStep | null {
	const code = scriptSource(name, input);
	if (code === null || code.length > SCRIPT_MAX) return null;
	const spans: Array<[number, number]> = [];
	const [step, ...more] = execCalls(code, spans);
	if (!step || more.length || !isTool(step) || step.computed) return null;
	const [from, to] = spans[0]!;
	return /^\s*(?:(?:text|image|notify)\s*\(\s*)?\(*\s*(?:await\s+)?$/.test(
		code.slice(0, from),
	) && /^[\s)]*(?:\.\w+\s*)?\)*\s*;?\s*$/.test(code.slice(to))
		? step
		: null;
}

const JS = /^(?:js|javascript|ts|typescript)$/i;
const SCRIPT_MAX = 200_000;
const CALLS_MAX = 50;
type Consts = Map<string, string>;
/** A declared name, a destructured list, an assigned name, or parameters. */
const BINDING =
	/^(?:(?:const|let|var)\s+([A-Za-z_$][\w$]*)|(?:const|let|var)\s*([[{][^;=]*?[\]}])\s*(?:=|of\b)|([A-Za-z_$][\w$]*)\s*=(?!=)|function\b[\s*]*[\w$]*\s*\(([^()]*)\)|\(([^()]*)\)\s*=>)/;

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

// Only collapse a complete, literal invocation. A script with additional
// statements or computed arguments must remain available for inspection.
export function wrappedCommand(input: unknown): ShellStep | null {
	const a = rec(input);
	const src = typeof input === "string" ? input : str(a.code);
	if (
		!src ||
		src.length > SCRIPT_MAX ||
		(a.language && !JS.test(String(a.language)))
	)
		return null;
	const start =
		/^\s*(?:await\s+)?(?:tools\s*\.\s*exec_command|eval\s*\(\s*load\s*\(\s*(["'`])(?:r|sh|shell|bash|run|exec_command)\1\s*\)\s*\))\s*\(\s*/.exec(
			src,
		);
	if (!start) return null;
	const at = start[0].length;
	if (isQuote(src[at])) {
		const literal = readString(src, at);
		if (!literal?.value?.trim()) return null;
		// Optional output-token limit and wait time, including a trailing comma.
		if (!/^(?:\s*,\s*\d+){0,2}\s*,?\s*\)\s*;?\s*$/.test(src.slice(literal.end)))
			return null;
		return { cmd: literal.value };
	}
	if (start[1] || src[at] !== "{") return null;
	const end = scanToDelimiter(src, at + 1, src.length, "}", true);
	if (end < 0 || !/^\s*,?\s*\)\s*;?\s*$/.test(src.slice(end + 1))) return null;
	const step = callStep(src, at, end + 1, new Map(), true);
	return step?.cmd.trim() ? step : null;
}

/** `spans` receives the source range of each step's call. */
export function execCalls(
	script: string,
	spans: Array<[number, number]> = [],
): CommandStep[] {
	const src = script.slice(0, SCRIPT_MAX);
	const out: CommandStep[] = [];
	const consts: Consts = new Map();
	const bound = new Set<string>();
	// Blocks are not tracked, so a name with two bindings has no known value.
	const bind = (name: string, value: string | null = null) => {
		if (bound.has(name)) consts.delete(name);
		else if (value !== null) consts.set(name, value);
		bound.add(name);
	};
	for (let i = 0; i < src.length && out.length < CALLS_MAX; ) {
		const afterComment = skipComment(src, i);
		if (afterComment !== null) {
			i = afterComment;
			continue;
		}
		if (isQuote(src[i])) {
			const s = readString(src, i);
			if (!s) break;
			i = s.end;
			continue;
		}
		const word = !/[\w$.]/.test(src[i - 1] ?? "");
		const m = word
			? /^(?:tools?\s*(?:\.\s*([A-Za-z_$][\w$]*)|\[\s*["'`]([\w.-]+)["'`]\s*\])|eval\s*\(\s*load\s*\(\s*(["'`])([\w.-]*)\3\s*\)\s*\))\s*\(/.exec(
					src.slice(i, i + 160),
				)
			: null;
		if (m) {
			const args = i + m[0].length;
			const end = scanToDelimiter(src, args, src.length, ")", true);
			if (end < 0) break;
			// Never evaluate code or resolve computed arguments. A stored helper is
			// opaque: only the shape of its literal input says what it does.
			const tool = m[1] ?? m[2];
			const steps = !tool
				? helperSteps(m[4] ?? "", src, args, end, consts)
				: tool === "exec_command"
					? [callStep(src, args, end, consts)]
					: [toolStep(tool, src, args, end, consts)];
			for (const step of steps ?? []) {
				out.push(step ?? { call: src.slice(i, end + 1) });
				spans.push([i, end + 1]);
			}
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
				bind(decl[1]!, statementEnds(src, v.end) ? v.value : null);
				i = v.end;
			} else {
				bind(decl[1]!);
				i = at;
			}
			continue;
		}
		const other =
			word || src[i] === "(" ? BINDING.exec(src.slice(i, i + 300)) : null;
		if (other) {
			for (const name of other
				.slice(1)
				.join(" ")
				.replace(/=[^,]*/g, "")
				.match(/[A-Za-z_$][\w$]*/g) ?? [])
				bind(name);
			i += other[0].length;
			continue;
		}
		i++;
	}
	return out;
}

/** True when no operator on this line or the next one continues the value. */
function statementEnds(src: string, from: number): boolean {
	const next = skipGap(src, from);
	if (next >= src.length || src[next] === ";") return true;
	return (
		src.slice(from, next).includes("\n") &&
		/^(?!(?:in|instanceof|as|satisfies)\b)[\w$}]/.test(
			src.slice(next, next + 12),
		)
	);
}

function toolStep(
	tool: string,
	src: string,
	from: number,
	end: number,
	consts: Consts,
): ToolStep | null {
	if (skipSpace(src, from) === end) return { tool, input: {} };
	const arg = literal(src, from, consts);
	if (!arg || (typeof arg.value !== "string" && !isRecord(arg.value)))
		return null;
	if (arg.computed && typeof arg.value === "string") return null;
	return {
		tool,
		input: arg.value,
		...(arg.computed && { computed: true }),
	};
}

const isRecord = (v: unknown): v is Record<string, unknown> =>
	!!v && typeof v === "object" && !Array.isArray(v);
const isStrings = (v: unknown): v is string[] =>
	Array.isArray(v) && v.length > 0 && v.every((x) => typeof x === "string");
const PATCH = /^\s*\*\*\* Begin Patch/;
const FILE = /^(?!\w+:\/\/)[^\s"'`]*(?:\/[^\s/]+|\w\.[A-Za-z]\w{0,9})$/;

const SHELL_NAMES = /^(?:r|sh|shell|bash|run|exec|exec_command|cmd|command)$/;
const TEXT_NAMES = /reply|respond|send|say|tell|type|note|message|post/i;
const COMMAND = /^[\w./~$"'{}()-]+\s+\S/;

const isCommand = (name: string, text: string) =>
	SHELL_NAMES.test(name)
		? !!text.trim()
		: !TEXT_NAMES.test(name) && COMMAND.test(text.trim());

function helperSteps(
	name: string,
	src: string,
	from: number,
	end: number,
	consts: Consts,
): CommandStep[] | null {
	const args: unknown[] = [];
	for (let i = from; skipSpace(src, i) < end; ) {
		const arg = literal(src, i, consts);
		if (!arg) return null;
		// A template keeps its computed parts as source. Other code says nothing.
		if (arg.computed && !args.length && src[skipGap(src, from)] !== "`")
			return null;
		// Two texts are an address and a message, or a name and a value.
		if (args.length && !arg.computed && typeof arg.value === "string")
			return null;
		args.push(arg.value);
		i = skipSpace(src, arg.end);
		if (i < end && src[i] !== ",") return null;
		i++;
	}
	const [input, ...rest] = args;
	if (typeof input === "string") {
		if (PATCH.test(input)) return [{ tool: "apply_patch", input }];
		if (!isCommand(name, input)) return null;
		const o = rec(rest[0]);
		const cwd = str(o.workdir) ?? str(o.cwd);
		return [{ cmd: input, ...(cwd && { cwd }) }];
	}
	if (isStrings(input))
		return input.some((c) => COMMAND.test(c.trim())) && !TEXT_NAMES.test(name)
			? input.map((cmd) => ({ cmd }))
			: null;
	if (!isRecord(input)) return null;
	const cmd = str(input.cmd) ?? str(input.command);
	if (cmd) {
		const cwd = str(input.workdir) ?? str(input.cwd);
		return [{ cmd, ...(cwd && { cwd }) }];
	}
	return fileEdits(input);
}

/** `{ path: [[old, new], [from, to, new]] }`, the input of an edit helper. */
function fileEdits(input: Record<string, unknown>): ToolStep[] | null {
	const files = Object.entries(input);
	if (!files.length) return null;
	const out: ToolStep[] = [];
	for (const [path, value] of files) {
		if (!FILE.test(path) || !Array.isArray(value)) return null;
		const list = isStrings(value) ? [value] : value;
		const edits = [];
		for (const e of list) {
			if (!isStrings(e) || e.length < 2 || e.length > 3) return null;
			const [first, second, text] = e as [string, string, string?];
			if (text === undefined) {
				edits.push({ old_string: first, new_string: second });
				continue;
			}
			// The script names only the two ends of the range that it replaces.
			const gap = `${first.endsWith("\n") ? "" : "\n"}⋯${second.startsWith("\n") ? "" : "\n"}`;
			edits.push({
				old_string: first + gap + second,
				new_string: text + second,
			});
		}
		if (!edits.length) return null;
		out.push({ tool: "edit", input: { file_path: path, edits } });
	}
	return out;
}

interface Literal {
	value: unknown;
	end: number;
	computed: boolean;
}

/** Reads one literal. The parts that only running the code can tell become text. */
function literal(
	src: string,
	from: number,
	consts: Consts,
	depth = 0,
): Literal | null {
	if (depth > 12) return null;
	const at = skipGap(src, from);
	const done = (value: unknown, end: number, computed = false) => {
		const next = skipGap(src, end);
		return next >= src.length || ",)]}".includes(src[next]!)
			? { value, end: next, computed }
			: null;
	};
	const open = src[at];
	const raw = /^String\s*\.\s*raw\s*(?=`)/.exec(src.slice(at, at + 24));
	if (raw || isQuote(open)) {
		const start = at + (raw?.[0].length ?? 0);
		const text = readString(src, start, consts);
		if (!text) return null;
		const body = src.slice(start + 1, text.end - 1);
		const hit =
			text.value === null
				? done(body, text.end, true)
				: done(raw ? body : text.value, text.end);
		if (hit) return hit;
	} else if (open === "[") {
		const list: unknown[] = [];
		let computed = false;
		for (let i = skipGap(src, at + 1); ; ) {
			if (src[i] === "]") {
				const hit = done(list, i + 1, computed);
				if (hit) return hit;
				break;
			}
			const item = literal(src, i, consts, depth + 1);
			if (!item) return null;
			list.push(item.value);
			computed ||= item.computed;
			i = item.end;
			if (src[i] === ",") i = skipGap(src, i + 1);
			else if (src[i] !== "]") return null;
		}
	} else if (open === "{") {
		const fields: Record<string, unknown> = {};
		let computed = false;
		for (let i = skipGap(src, at + 1); ; ) {
			if (src[i] === "}") {
				const hit = done(fields, i + 1, computed);
				if (hit) return hit;
				break;
			}
			const quoted = isQuote(src[i]) ? readString(src, i) : null;
			const word = /^(?:[A-Za-z_$][\w$]*|\d+)/.exec(src.slice(i, i + 80))?.[0];
			const key = quoted ? quoted.value : word;
			if (key === null || key === undefined || key === "__proto__") return null;
			i = skipGap(src, quoted ? quoted.end : i + key.length);
			if (src[i] === ":") {
				const item = literal(src, i + 1, consts, depth + 1);
				if (!item) return null;
				fields[key] = item.value;
				computed ||= item.computed;
				i = item.end;
			} else {
				const known = quoted ? undefined : consts.get(key);
				fields[key] = known ?? `\${${key}}`;
				computed ||= known === undefined;
			}
			if (src[i] === ",") i = skipGap(src, i + 1);
			else if (src[i] !== "}") return null;
		}
	} else {
		const word = /^-?[\w$.]+/.exec(src.slice(at, at + 64))?.[0] ?? "";
		const known =
			word === "true"
				? true
				: word === "false"
					? false
					: word === "null" || word === "undefined"
						? null
						: /^-?\d/.test(word) &&
								Number.isFinite(Number(word.replace(/_/g, "")))
							? Number(word.replace(/_/g, ""))
							: consts.get(word);
		const hit = known === undefined ? null : done(known, at + word.length);
		if (hit) return hit;
	}
	const end = scanToDelimiter(src, at, src.length, ",)]}", true);
	if (end <= at) return null;
	return {
		value: `\${${src.slice(at, end).trim()}}`,
		end,
		computed: true,
	};
}

function skipGap(src: string, from: number): number {
	for (let i = from; ; ) {
		i = skipSpace(src, i);
		const after = skipComment(src, i);
		if (after === null) return i;
		i = after;
	}
}

function callStep(
	src: string,
	from: number,
	to: number,
	consts: Consts,
	literalsOnly = false,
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
	const fields = objectFields(src, i + 1, to, consts, literalsOnly);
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
	literalsOnly = false,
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
			if (literalsOnly) return null;
			if (src[i] === ",") i++;
			continue;
		}
		if (src[i] !== ":") return null;
		i = skipSpace(src, i + 1);
		const valueStart = i;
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
		if (
			literalsOnly &&
			(fields.has(key) ||
				(value === null &&
					!/^(?:\d+|true|false|null)$/.test(src.slice(valueStart, i).trim())))
		)
			return null;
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

function escapeAt(src: string, at: number) {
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

function execResult(line: string) {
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

export function folderLabel(
	dir: string | undefined | null,
	project: string | undefined | null,
) {
	if (!dir?.trim()) return null;
	const root = project?.replace(/\/+$/, "");
	let abs = dir.trim();
	if (!abs.startsWith("/") && !abs.startsWith("~") && root) {
		const parts = root.split("/");
		for (const part of abs.split("/")) {
			if (part === "..") {
				if (parts.length > 1) parts.pop();
			} else if (part && part !== ".") parts.push(part);
		}
		abs = parts.join("/");
	}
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
