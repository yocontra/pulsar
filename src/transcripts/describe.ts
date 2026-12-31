import {
	type CommandStep,
	commandRun,
	isShell,
	isTool,
	shellCommand,
	wrappedCommand,
} from "./command.ts";
import { asStr, lineCount, pick, rec } from "./shared.ts";
import { messageContent } from "./tool-text.ts";
import type { ToolDetail, TranscriptTodo } from "./types.ts";

export { shellCommand };

export type ToolKind =
	| "shell"
	| "code"
	| "read"
	| "image"
	| "edit"
	| "patch"
	| "write"
	| "notebook"
	| "search"
	| "list"
	| "websearch"
	| "fetch"
	| "todo"
	| "plan"
	| "question"
	| "task"
	| "message"
	| "wait"
	| "skill"
	| "tools"
	| "mcp"
	| "advisor"
	| "other";

export type TargetAs =
	| "path"
	| "cmd"
	| "code"
	| "query"
	| "url"
	| "name"
	| "text";

export interface ToolLine {
	kind: ToolKind;
	verb: string;
	target?: { text: string; as: TargetAs; lang?: string };
	facts: string[];
}

const KIND_ALIASES: [ToolKind, string][] = [
	[
		"shell",
		"bash,shell,exec_command,local_shell,local_shell_call,run_terminal_cmd,run_command,monitor,bashoutput,bash_output,killshell,kill_shell,taskstop,write_stdin",
	],
	["code", "exec,eval"],
	["read", "read,view,read_file,notebookread,cat"],
	["image", "view_image"],
	["edit", "edit,edit_file,multiedit,str_replace,str_replace_editor"],
	["patch", "apply_patch,patch"],
	["write", "write,create,write_file"],
	["notebook", "notebookedit,notebook_edit"],
	["search", "grep,search,rg,codebase_search"],
	["list", "glob,ls,find,list,list_dir"],
	["websearch", "websearch,web_search,web_search_call"],
	["fetch", "webfetch,web_fetch,fetch"],
	["todo", "todowrite,todoread,update_steps,update_plan,todo"],
	["plan", "exitplanmode,enterplanmode"],
	["question", "askuserquestion,ask,question,request_user_input"],
	["task", "task,agent,spawn_agent"],
	["message", "sendmessage,send_message,send_input,followup_task"],
	["wait", "wait,wait_agent"],
	["skill", "skill"],
	["tools", "toolsearch"],
	["advisor", "advisor"],
];
const KINDS: Record<string, ToolKind> = Object.create(null);
for (const [kind, names] of KIND_ALIASES)
	for (const n of names.split(",")) KINDS[n] = kind;

export function mcpName(name: string): { server: string; tool: string } | null {
	// Some transcripts retain only the tool, or flatten the server separator.
	const context =
		/^(?:mcp__?)?(?:(?:plugin_)?(?:context[-_]mode_+){1,2})?(ctx_(?:execute(?:_file)?|batch(?:_execute)?|search|index|fetch_and_index|stats|doctor|purge|resume|upgrade))$/i.exec(
			name,
		);
	if (context) return { server: "context-mode", tool: context[1]! };
	const m =
		/^mcp__(.+?)__(.+)$/i.exec(name) ??
		/^mcp_([a-z0-9-]+)_(.+)$/i.exec(name) ??
		/^mcp__([a-z0-9][a-z0-9_]*)$/i.exec(name);
	if (!m) return null;
	return m[2] ? { server: m[1]!, tool: m[2] } : { server: "", tool: m[1]! };
}

const mcpLabel = (m: { server: string; tool: string }) =>
	m.server ? `${m.server}.${m.tool}` : m.tool;

const protocolKinds: Record<string, ToolKind> = {
	read: "read",
	edit: "edit",
	delete: "edit",
	move: "edit",
	search: "search",
	execute: "shell",
	fetch: "fetch",
};
export const permitsFileEdit = (kind: string | null | undefined) =>
	!kind ||
	kind === "edit" ||
	kind === "delete" ||
	kind === "move" ||
	kind === "other";

// Codex stores the bare tool name. Other harnesses keep the MCP namespace.
const isJS = (name: string) => /^(?:js|javascript)$/i.test(name);

export function toolKind(name: string, protocolKind?: string): ToolKind {
	const mcp = mcpName(name);
	if (isJS(mcp?.tool ?? name)) return "code";
	if (mcp) return "mcp";
	return (
		KINDS[name.toLowerCase()] ??
		(protocolKind && Object.hasOwn(protocolKinds, protocolKind)
			? protocolKinds[protocolKind]
			: undefined) ??
		"other"
	);
}

export function oneLine(text: string, max = 80): string {
	const first = text.trim().split("\n")[0] ?? "";
	const flat = first.replace(/\s+/g, " ").trim();
	const more = text.trim().includes("\n") ? " …" : "";
	return flat.length > max ? `${flat.slice(0, max - 1)}…` : flat + more;
}

export function toolLabel(name: string): string {
	const mcp = mcpName(name);
	if (mcp) return mcpLabel(mcp);
	const words = name
		.replace(/[_-]+/g, " ")
		.replace(/([a-z])([A-Z])/g, "$1 $2")
		.toLowerCase()
		.trim();
	return words.charAt(0).toUpperCase() + words.slice(1);
}

export const toolPath = (input: unknown): string =>
	pick(
		rec(input),
		"file_path",
		"path",
		"notebook_path",
		"filePath",
		"target_file",
	);

export type Todo = TranscriptTodo;

function todoStatus(v: unknown): Todo["status"] {
	const s = asStr(v).toLowerCase();
	if (["completed", "done", "complete"].includes(s)) return "done";
	if (["in_progress", "active", "in-progress"].includes(s)) return "active";
	return s === "cancelled" || s === "canceled" ? "cancelled" : "todo";
}

export function todos(input: unknown): Todo[] | null {
	const a = rec(input);
	const list = Array.isArray(a.todos)
		? a.todos
		: Array.isArray(a.plan)
			? a.plan
			: null;
	if (list)
		return list.map((t) => {
			const o = rec(t);
			return {
				text: asStr(o.content) || asStr(o.step) || asStr(o.text) || asStr(t),
				status: todoStatus(o.status),
			};
		});
	if (!Array.isArray(a.list)) return null;
	const out: Todo[] = [];
	for (const phase of a.list)
		for (const item of Array.isArray(rec(phase).items)
			? (rec(phase).items as unknown[])
			: [])
			out.push({
				text: asStr(item) || asStr(rec(item).text),
				status: todoStatus(rec(item).status),
			});
	return out;
}

export interface Question {
	question: string;
	header?: string;
	options: Array<{ label: string; description?: string }>;
	multi?: boolean;
}

export function questions(input: unknown): Question[] {
	const a = rec(input);
	const list = Array.isArray(a.questions)
		? a.questions
		: asStr(a.question)
			? [a]
			: [];
	return list.map((q) => {
		const o = rec(q);
		const options = Array.isArray(o.options) ? o.options : [];
		return {
			question: asStr(o.question) || asStr(o.text),
			...(asStr(o.header) ? { header: asStr(o.header) } : {}),
			options: options.map((x) => {
				const opt = rec(x);
				return {
					label: asStr(opt.label) || asStr(x),
					...(asStr(opt.description)
						? { description: asStr(opt.description) }
						: {}),
				};
			}),
			...(o.multiSelect === true || o.multiple === true ? { multi: true } : {}),
		};
	});
}

export interface PatchFile {
	path: string;
	op: "add" | "update" | "delete";
	moveTo?: string;
	lines: string[];
	added: number;
	removed: number;
}

export function patchFiles(patch: string): PatchFile[] {
	const files: PatchFile[] = [];
	let cur: PatchFile | null = null;
	for (const line of patch.split(/\r?\n/)) {
		const head = /^\*\*\* (Add|Update|Delete) File: (.+)$/.exec(line);
		if (head) {
			cur = {
				path: head[2]!.trim(),
				op: head[1]!.toLowerCase() as PatchFile["op"],
				lines: [],
				added: 0,
				removed: 0,
			};
			files.push(cur);
			continue;
		}
		if (!cur || line.startsWith("*** End")) continue;
		const move = /^\*\*\* Move to: (.+)$/.exec(line);
		if (move) {
			cur.moveTo = move[1]!.trim();
			continue;
		}
		if (line.startsWith("@@")) {
			cur.lines.push(line);
			continue;
		}
		if (line.startsWith("+")) cur.added++;
		else if (line.startsWith("-")) cur.removed++;
		cur.lines.push(line);
	}
	return files;
}

export function patchText(input: unknown): string {
	return typeof input === "string"
		? input
		: asStr(rec(input).input) ||
				asStr(rec(input).patch) ||
				asStr(rec(input).patchText);
}

export function patchTotals(patch: string) {
	const files = patchFiles(patch);
	let added = 0;
	let removed = 0;
	for (const f of files) {
		added += f.added;
		removed += f.removed;
	}
	return { files, added, removed };
}

export function editStats(input: unknown): { added: number; removed: number } {
	const a = rec(input);
	const edits = Array.isArray(a.edits) ? a.edits : [a];
	let added = 0;
	let removed = 0;
	for (const e of edits) {
		const o = rec(e);
		added += lineCount(
			pick(o, "new_string", "newText", "new_str", "newString"),
		);
		removed += lineCount(
			pick(o, "old_string", "oldText", "old_str", "oldString"),
		);
	}
	return { added, removed };
}

export function shortPath(path: string, cwd: string | null): string {
	if (cwd && path.startsWith(`${cwd}/`)) return path.slice(cwd.length + 1);
	return path;
}

export function pathSelector(path: string): {
	path: string;
	ranges: Array<{ start: number; end?: number; last?: number }>;
	raw: boolean;
} | null {
	const m =
		/^(.+?):((?:raw|\d+(?:[-+]\d+)?|-\d+)(?:[,:](?:raw|\d+(?:[-+]\d+)?|-\d+))*)$/i.exec(
			path,
		);
	if (!m || /^[a-z][a-z0-9+.-]*:\/\/[^/]*$/i.test(m[1]!)) return null;
	const ranges: Array<{ start: number; end?: number; last?: number }> = [];
	let raw = false;
	for (const chunk of m[2]!.split(/[,:]/)) {
		if (/^raw$/i.test(chunk)) raw = true;
		else if (chunk.startsWith("-"))
			ranges.push({ start: 0, last: Number(chunk.slice(1)) });
		else {
			const [a, op, b] = /^(\d+)(?:([-+])(\d+))?$/.exec(chunk)!.slice(1);
			const start = Number(a);
			ranges.push(
				op === "+"
					? { start, end: start + Number(b) }
					: { start, ...(b ? { end: Number(b) } : {}) },
			);
		}
	}
	return { path: m[1]!, ranges, raw };
}

function selectorFacts(
	sel: NonNullable<ReturnType<typeof pathSelector>>,
): string[] {
	const out = sel.ranges.map((r) =>
		r.last
			? `last ${r.last} lines`
			: r.end
				? `lines ${r.start}–${r.end}`
				: `from line ${r.start}`,
	);
	if (sel.raw) out.push("raw");
	return out;
}

const FIRST_KEYS = [
	"description",
	"i",
	"title",
	"query",
	"url",
	"name",
	"to",
	"prompt",
	"message",
	"id",
];
function firstString(a: Record<string, unknown>): string {
	for (const k of FIRST_KEYS) {
		const v = asStr(a[k]);
		if (v.trim()) return v;
	}
	for (const v of Object.values(a))
		if (typeof v === "string" && v.trim() && v.length < 200) return v;
	return "";
}

const LANG: Record<string, string> = {
	py: "Python",
	python: "Python",
	js: "JavaScript",
	javascript: "JavaScript",
	ts: "TypeScript",
	typescript: "TypeScript",
	sh: "shell",
	bash: "shell",
	rb: "Ruby",
	ruby: "Ruby",
};

export function scriptLanguage(input: unknown, name = ""): string | null {
	return typeof input === "string" || isJS(mcpName(name)?.tool ?? name)
		? "javascript"
		: asStr(rec(input).language) || null;
}

function scriptPreview(code: string, lang: string | null): ToolLine["target"] {
	const text = code.trim();
	if (!text) return undefined;
	const end = text.indexOf("\n");
	const length = Math.min(end < 0 ? text.length : end, 80);

	return {
		as: "code",
		text: text.slice(0, length) + (length < text.length ? " …" : ""),
		...(lang && { lang }),
	};
}

const TODO_OPS: Record<string, [string, string]> = {
	done: ["Checked off", "Checking off"],
	start: ["Started", "Starting"],
	drop: ["Dropped", "Dropping"],
	rm: ["Removed", "Removing"],
};

const CHANGES = /^(?:edit|patch|write|notebook)$/;

/** A script is described by the most telling thing that it does. */
function scriptLine(
	steps: CommandStep[],
	opts: { cwd?: string | null; done?: boolean },
): ToolLine {
	const changes = steps
		.filter(isTool)
		.filter((s) => CHANGES.test(toolKind(s.tool)));
	const files = new Set(
		changes.flatMap((s) =>
			toolKind(s.tool) === "patch"
				? patchFiles(patchText(s.input)).map((f) => f.path)
				: (toolPath(s.input) ?? []),
		),
	).size;
	const first = changes[0] ?? steps.find(isShell) ?? steps.find(isTool)!;
	const line = isTool(first)
		? describeCall(first.tool, first.input, opts)
		: describeCall(
				"exec_command",
				{ cmd: (first as { cmd: string }).cmd },
				opts,
			);
	const said = Math.max(1, changes.length);
	if (files > 1) line.target = { as: "text", text: `${files} files` };
	const more = steps.length - said;
	return {
		...line,
		// The provider's own card needs the call itself, not the script.
		kind: line.kind === "mcp" ? "code" : line.kind,
		facts: [
			...(changes.length > 1 ? [] : line.facts),
			...(more > 0 ? [`+${more} more`] : []),
		],
	};
}

export function describeCall(
	name: string,
	input: unknown,
	opts: { cwd?: string | null; done?: boolean; protocolKind?: string } = {},
): ToolLine {
	const done = opts.done ?? true;
	const cwd = opts.cwd ?? null;
	const lower = name.toLowerCase();
	const kind = toolKind(name, opts.protocolKind);
	const a = rec(input);
	const rawPath = toolPath(input);
	const path = rawPath ? shortPath(rawPath, cwd) : "";
	const facts: string[] = [];
	const t = (text: string, as: TargetAs) =>
		text.trim() ? { text: text.trim(), as } : undefined;
	const l = (
		pair: string,
		target?: ToolLine["target"],
		f = facts,
		k = kind,
	): ToolLine => {
		const [past, now] = pair.split("|") as [string, string];
		return { kind: k, verb: done ? past : now, target, facts: f };
	};
	switch (kind) {
		case "shell": {
			if (lower === "monitor")
				return l(
					"Watched|Watching",
					t(asStr(a.description), "text") ?? t(shellCommand(input), "cmd"),
				);
			if (lower === "bashoutput" || lower === "bash_output")
				return l(
					"Checked output of|Checking output of",
					t(pick(a, "bash_id", "shell_id"), "name"),
				);
			if (
				lower === "killshell" ||
				lower === "kill_shell" ||
				lower === "taskstop"
			)
				return l(
					"Stopped|Stopping",
					t(pick(a, "task_id", "shell_id", "bash_id"), "name"),
				);
			if (lower === "write_stdin")
				return l(
					a.chars === "" || a.chars === undefined
						? "Waited for|Waiting for"
						: "Sent input to|Sending input to",
					t(String(a.session_id ?? ""), "name"),
				);
			if (a.async === true) facts.push("in background");
			return l("Ran|Running", t(shellCommand(input), "cmd"));
		}
		case "code": {
			const wrapped = wrappedCommand(input);
			if (wrapped)
				return l("Ran|Running", t(wrapped.cmd, "cmd"), facts, "shell");
			const run = pick(a, "title", "i") ? null : commandRun(name, input);
			if (run?.script) return scriptLine(run.steps, opts);
			if (typeof input === "string")
				return l(
					"Ran script|Running script",
					scriptPreview(input, scriptLanguage(input)),
				);
			const rawLang = scriptLanguage(input, name) ?? "";
			const target =
				t(pick(a, "title", "i"), "text") ??
				scriptPreview(asStr(a.code), rawLang);
			if (isJS(mcpName(name)?.tool ?? name))
				return l("Ran script|Running script", target);
			const langKey = rawLang.toLowerCase();
			const lang = Object.hasOwn(LANG, langKey) ? LANG[langKey]! : rawLang;
			return l(
				lang ? `Ran ${lang}|Running ${lang}` : "Ran code|Running code",
				target,
			);
		}
		case "read": {
			if (/^xd:\/\//i.test(path))
				return l(
					"Read docs for|Reading docs for",
					t(
						path
							.slice(5)
							.replace(/^mcp__/i, "")
							.replace(/:raw$/i, "") || "all tools",
						"name",
					),
				);
			const off = Number(a.offset),
				lim = Number(a.limit);
			if (Number.isFinite(off) && off > 0 && Number.isFinite(lim) && lim > 0)
				facts.push(`lines ${off}–${off + lim - 1}`);
			const files = rawPath.split(/,\s+/).map((one) => {
				const sel = pathSelector(one);
				if (sel) facts.push(...selectorFacts(sel));
				return shortPath(sel?.path ?? one, cwd);
			});
			if (files.length === 1 && /^proc:\/\//i.test(files[0]!))
				return l(
					"Read output of|Reading output of",
					t(files[0]!.slice(7), "name"),
				);
			if (files.length === 1 && /^https?:\/\//i.test(files[0]!))
				return l("Fetched|Fetching", t(files[0]!, "url"));
			return l("Read|Reading", t(files.join(", "), "path"));
		}
		case "image":
			return l("Viewed|Viewing", t(path, "path"));
		case "edit": {
			const { added, removed } = editStats(input);
			if (added || removed) facts.push(`+${added} −${removed}`);
			const n = Array.isArray(a.edits) ? a.edits.length : 0;
			if (n > 1) facts.unshift(`${n} edits`);
			return l("Edited|Editing", t(path, "path"));
		}
		case "patch": {
			const { files, added, removed } = patchTotals(patchText(input));
			if (files.length === 1) {
				const f = files[0]!;
				const pair =
					f.op === "add"
						? "Created|Creating"
						: f.op === "delete"
							? "Deleted|Deleting"
							: "Edited|Editing";
				return l(pair, t(shortPath(f.path, cwd), "path"), [
					`+${added} −${removed}`,
				]);
			}
			return l(
				"Patched|Patching",
				t(files.length ? `${files.length} files` : "files", "text"),
				files.length ? [`+${added} −${removed}`] : [],
			);
		}
		case "write": {
			if (/^proc:\/\//i.test(path))
				return l(
					"Sent input to|Sending input to",
					t(path.slice(7), "name"),
					facts,
					"other",
				);
			const n = lineCount(asStr(a.content));
			if (n) facts.push(`${n} ${n === 1 ? "line" : "lines"}`);
			return l("Wrote|Writing", t(path, "path"));
		}
		case "notebook": {
			const m = asStr(a.edit_mode);
			const pair =
				m === "insert"
					? "Added a cell to|Adding a cell to"
					: m === "delete"
						? "Deleted a cell in|Deleting a cell in"
						: "Edited a cell in|Editing a cell in";
			return l(pair, t(path, "path"));
		}
		case "search": {
			const where = pick(a, "path", "glob", "include");
			if (where) facts.push(`in ${shortPath(where, cwd)}`);
			return l(
				"Searched for|Searching for",
				t(pick(a, "pattern", "query", "regex"), "query"),
			);
		}
		case "list": {
			const q = pick(a, "pattern", "glob");
			if (q && path) facts.push(`in ${path}`);
			return l(
				q ? "Found files|Finding files" : "Listed|Listing",
				q ? t(q, "query") : t(path, "path"),
			);
		}
		case "websearch": {
			const action = rec(a.action);
			const q =
				asStr(a.query) ||
				asStr(action.query) ||
				(Array.isArray(action.queries) ? asStr(action.queries[0]) : "");
			return l("Searched the web for|Searching the web for", t(q, "query"));
		}
		case "fetch":
			return l("Fetched|Fetching", t(asStr(a.url), "url"));
		case "todo": {
			const list = todos(input);
			if (list?.length)
				facts.push(
					`${list.filter((x) => x.status === "done").length} of ${list.length} done`,
				);
			const op = asStr(a.op),
				task = asStr(a.task);
			if (task && Object.hasOwn(TODO_OPS, op))
				return l(`${TODO_OPS[op]![0]}|${TODO_OPS[op]![1]}`, t(task, "text"));
			const readOp = lower === "todoread" || op === "list" || op === "get";
			return l(
				readOp
					? "Checked the plan|Checking the plan"
					: "Updated the plan|Updating the plan",
				op && !list ? t(op, "name") : undefined,
			);
		}
		case "plan":
			return l(
				lower === "enterplanmode"
					? "Started planning|Starting to plan"
					: "Proposed a plan|Proposing a plan",
			);
		case "question": {
			const qs = questions(input);
			if (qs.length > 1) facts.push(`${qs.length} questions`);
			return l(
				"Asked you|Asking you",
				t(qs[0]?.question || asStr(a.i), "text"),
			);
		}
		case "task": {
			const tasks = Array.isArray(a.tasks) ? a.tasks : null;
			if (tasks && tasks.length > 1) facts.push(`${tasks.length} tasks`);
			const first = tasks ? rec(tasks[0]) : {};
			const agentType = pick(a, "subagent_type", "agent_type");
			return l(
				"Ran subagent|Running subagent",
				t(
					pick(a, "description", "task_name", "name", "i") ||
						asStr(first.name) ||
						messageContent(asStr(a.message), asStr(a.task), asStr(a.prompt))
							.text,
					"text",
				),
				[...(agentType ? [agentType] : []), ...facts],
			);
		}
		case "message":
			return l(
				"Messaged|Messaging",
				t(pick(a, "to", "recipient", "target", "id"), "name"),
			);
		case "wait": {
			const ids = Array.isArray(a.ids) ? a.ids.map(String) : [];
			return ids.length
				? l("Waited for|Waiting for", t(ids.join(", "), "name"))
				: l("Waited|Waiting", t(asStr(a.i), "text"));
		}
		case "skill":
			return l(
				"Loaded skill|Loading skill",
				t(pick(a, "skill", "name"), "name"),
			);
		case "tools":
			return l(
				"Loaded tools|Loading tools",
				t(asStr(a.query).replace(/^select:/, ""), "query"),
			);
		case "mcp": {
			const arg = firstString(a);
			return l(
				"Called|Calling",
				{ text: mcpLabel(mcpName(name)!), as: "name" },
				arg ? [oneLine(arg, 60)] : [],
			);
		}
		case "advisor":
			return l("Asked the advisor|Asking the advisor");
		default:
			if (lower === "run_workflow")
				return l(
					"Ran workflow|Running workflow",
					t(asStr(a.description), "text") ?? t(path, "path"),
				);
			return {
				kind,
				verb: toolLabel(name),
				target: t(path || oneLine(firstString(a), 80), path ? "path" : "text"),
				facts,
			};
	}
}

export function callLine(line: ToolLine): string {
	let target = "";
	if (line.target?.as === "cmd") target = `\`${oneLine(line.target.text)}\``;
	else if (line.target?.as === "query")
		target = `"${oneLine(line.target.text, 60)}"`;
	else if (line.target) target = oneLine(line.target.text);
	const sep = line.kind === "question" || line.kind === "wait" ? ": " : " ";
	return [[line.verb, target].filter(Boolean).join(sep), ...line.facts].join(
		" · ",
	);
}

function span(ms: number): string {
	if (ms >= 60_000 && ms % 60_000 === 0) return `${ms / 60_000} min`;
	return `${Math.round(ms / 1000)} s`;
}

const noun = (n: number, one: string, many = `${one}s`) =>
	`${n.toLocaleString("en-US")} ${n === 1 ? one : many}`;

export function resultFacts(
	kind: ToolKind,
	detail: ToolDetail | undefined,
	isError: boolean | undefined,
): string[] {
	const d = detail ?? {};
	if (d.denied) return ["denied"];
	if (d.interrupted) return ["interrupted"];
	if (d.timedOutMs) return [`timed out after ${span(d.timedOutMs)}`];
	if (d.background) return ["in background"];
	const out: string[] = [];
	if (kind === "shell" && d.exitCode !== undefined && d.exitCode !== 0)
		out.push(`exit ${d.exitCode}`);
	else if (isError) out.push("failed");
	if (isError) return out;
	if (d.links) out.push(noun(d.links.length, "result"));
	if (d.answers?.length) out.push(`“${oneLine(d.answers[0]!.answer, 40)}”`);
	if (d.count !== undefined)
		out.push(
			kind === "list"
				? noun(d.count, "file")
				: d.count === 0
					? "no matches"
					: noun(d.count, "match", "matches"),
		);
	if (d.lines !== undefined && (kind === "read" || kind === "tools"))
		out.push(kind === "tools" ? noun(d.lines, "tool") : noun(d.lines, "line"));
	return out;
}

const ACTIONS: Partial<Record<ToolKind, [string, string]>> = {
	shell: ["Ran a command", "Requested a command"],
	read: ["Read workspace files", "Requested a file read"],
	list: ["Read workspace files", "Requested a file read"],
	edit: ["Finished a file change", "Requested a file change"],
	patch: ["Finished a file change", "Requested a file change"],
	write: ["Finished a file change", "Requested a file change"],
	notebook: ["Finished a file change", "Requested a file change"],
	search: ["Received search results", "Requested a search"],
	websearch: ["Received search results", "Requested a search"],
	fetch: ["Received search results", "Requested a search"],
	task: ["Received a subagent result", "Requested a subagent task"],
};

export function toolAction(name: unknown, completed: boolean): string {
	if (name === "run_workflow")
		return completed ? "Finished a workflow" : "Started a workflow";
	const pair = typeof name === "string" ? ACTIONS[toolKind(name)] : undefined;
	return pair
		? pair[completed ? 0 : 1]
		: completed
			? "Received a tool result"
			: "Called a tool";
}
