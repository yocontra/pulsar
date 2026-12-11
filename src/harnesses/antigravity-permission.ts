import { readFile } from "node:fs/promises";
import { homedir } from "node:os";
import { isAbsolute, join, relative, resolve } from "node:path";

const words = (s: string) => new Set(s.split(" "));

/** Read-only / planning / orchestration built-ins that never prompt in Antigravity. */
export const ALWAYS_SAFE_ANTIGRAVITY_TOOLS = words(
	"list_dir find_by_name grep_search view_file_outline view_code_item search_web read_url_content update_steps ask_question enter_plan_mode exit_plan_mode manage_task manage_subagents invoke_subagent define_subagent send_message schedule swarm list_resources read_resource task_boundary notify_user command_status send_command_input read_terminal",
);

export const ANTIGRAVITY_EDIT_TOOLS = words(
	"write_file edit_file write_to_file replace_file_content multi_replace_file_content",
);

export const ANTIGRAVITY_READ_TOOLS = words("read_file view_file");

export interface AntigravityPermissionSettings {
	allow: string[];
	deny: string[];
	ask: string[];
	allowNonWorkspaceAccess: boolean;
}

const str = (v: unknown) => (typeof v === "string" && v ? v : null);
const strList = (v: unknown) =>
	Array.isArray(v)
		? v.filter((x): x is string => typeof x === "string" && !!x)
		: [];

/** Loads global and workspace Antigravity permission rules and workspace-access flags. */
export async function loadAntigravityPermissionSettings(
	opts: { cwd?: string | null; workspacePaths?: string[]; home?: string } = {},
): Promise<AntigravityPermissionSettings> {
	const home = opts.home ?? homedir();
	const out: AntigravityPermissionSettings = {
		allow: [],
		deny: [],
		ask: [],
		allowNonWorkspaceAccess: false,
	};
	const roots = [
		...new Set(
			[...(opts.workspacePaths ?? []), ...(opts.cwd ? [opts.cwd] : [])]
				.filter(Boolean)
				.map((r) => resolve(r)),
		),
	];
	const files = [
		join(home, ".gemini", "antigravity-cli", "settings.json"),
		...roots.flatMap((r) => [
			join(r, ".gemini", "settings.json"),
			join(r, ".agents", "settings.json"),
		]),
	];
	const docs = await Promise.all(
		files.map(async (f) => {
			try {
				const v = JSON.parse(await readFile(f, "utf8"));
				return v && typeof v === "object" && !Array.isArray(v)
					? (v as Record<string, unknown>)
					: null;
			} catch {
				return null;
			}
		}),
	);
	for (const doc of docs) {
		if (!doc) continue;
		if (typeof doc.allowNonWorkspaceAccess === "boolean")
			out.allowNonWorkspaceAccess = doc.allowNonWorkspaceAccess;
		const p = doc.permissions;
		if (p && typeof p === "object" && !Array.isArray(p)) {
			const r = p as Record<string, unknown>;
			out.allow.push(...strList(r.allow));
			out.deny.push(...strList(r.deny));
			out.ask.push(...strList(r.ask));
		}
	}
	return out;
}

function globMatch(pattern: string, value: string): boolean {
	const esc = pattern.replace(/[.+?^${}()|[\]\\]/g, "\\$&");
	return new RegExp(`^${esc.replaceAll("*", ".*")}$`).test(value);
}

export function antigravityToolPath(
	args: Record<string, unknown>,
): string | null {
	return str(
		args.Path ??
			args.TargetFile ??
			args.AbsolutePath ??
			args.path ??
			args.file_path,
	);
}

function mcpTarget(
	toolName: string,
	args: Record<string, unknown>,
): string | null {
	if (toolName === "call_mcp_tool") {
		const s = str(args.ServerName);
		const t = str(args.ToolName);
		return s && t ? `${s}/${t}` : null;
	}
	if (!toolName.startsWith("mcp__")) return null;
	const rest = toolName.slice(5);
	const i = rest.indexOf("__");
	return i > 0 ? `${rest.slice(0, i)}/${rest.slice(i + 2)}` : null;
}

/** Evaluates one Antigravity permission rule against a tool call or normalized approval. */
export function matchesAntigravityRule(
	rule: string,
	toolName: string,
	args: Record<string, unknown>,
): boolean {
	const t = rule.trim();
	if (!t) return false;
	const paren = t.indexOf("(");
	if (paren < 0) return t === toolName;
	if (!t.endsWith(")")) return false;
	const kind = t.slice(0, paren).trim();
	const pattern = t.slice(paren + 1, -1);
	if (!kind || !pattern) return false;
	if (kind === "command") {
		if (toolName !== "run_command") return false;
		const cmd = (str(args.CommandLine) ?? str(args.command) ?? "").trim();
		return (
			!!cmd &&
			(globMatch(pattern, cmd) ||
				(pattern.endsWith(" *") && cmd === pattern.slice(0, -2)))
		);
	}
	if (kind === "mcp") {
		const target = mcpTarget(toolName, args);
		return target ? globMatch(pattern, target) : false;
	}
	if (kind !== toolName) return false;
	const target =
		antigravityToolPath(args) ??
		(str(args.CommandLine) ?? str(args.command))?.trim() ??
		null;
	return target ? globMatch(pattern, target) : false;
}

/** True when `filePath` resolves inside one of the workspace roots (or `cwd`). */
export function isPathInsideWorkspaces(
	filePath: string,
	workspacePaths: string[],
	cwd?: string | null,
): boolean {
	const roots = (workspacePaths.length ? workspacePaths : cwd ? [cwd] : [])
		.filter(Boolean)
		.map((r) => resolve(r));
	if (!roots.length) return false;
	const target = isAbsolute(filePath)
		? resolve(filePath)
		: cwd
			? resolve(cwd, filePath)
			: resolve(filePath);
	return roots.some((root) => {
		const rel = relative(root, target);
		return rel === "" || (!rel.startsWith("..") && !isAbsolute(rel));
	});
}

/** Returns whether Pulsar should relay a `PreToolUse` call to `approval.request`. */
export function shouldPromptAntigravityTool(params: {
	toolName: string;
	args: Record<string, unknown>;
	cwd?: string | null;
	workspacePaths?: string[];
	mode?: string | null;
	settings: AntigravityPermissionSettings;
}): { prompt: boolean; reason: string } {
	const {
		toolName,
		args,
		cwd = null,
		workspacePaths = [],
		mode = null,
		settings,
	} = params;
	const any = (rules: string[]) =>
		rules.some((r) => matchesAntigravityRule(r, toolName, args));
	if (any(settings.deny)) return { prompt: false, reason: "denied-by-rule" };
	if (mode === "auto") return { prompt: false, reason: "auto-mode" };
	if (any(settings.ask)) return { prompt: true, reason: "ask-rule" };
	if (any(settings.allow)) return { prompt: false, reason: "allowed-by-rule" };
	if (ALWAYS_SAFE_ANTIGRAVITY_TOOLS.has(toolName))
		return { prompt: false, reason: "safe-tool" };
	const path = antigravityToolPath(args);
	if (ANTIGRAVITY_READ_TOOLS.has(toolName)) {
		const ok =
			!path ||
			settings.allowNonWorkspaceAccess ||
			isPathInsideWorkspaces(path, workspacePaths, cwd);
		return {
			prompt: !ok,
			reason: ok ? "workspace-read" : "non-workspace-read",
		};
	}
	if (ANTIGRAVITY_EDIT_TOOLS.has(toolName)) {
		const ok =
			mode === "accept-edits" &&
			!!path &&
			isPathInsideWorkspaces(path, workspacePaths, cwd);
		return { prompt: !ok, reason: ok ? "accept-edits" : "edit" };
	}
	return { prompt: true, reason: "tool" };
}

/** Keeps exact tool arguments for Prove Human hashing and suggests narrow session rules. */
export function normalizeAntigravityApprovalTool(
	toolName: string,
	args: Record<string, unknown>,
	opts: { cwd?: string | null; workspacePaths?: string[] } = {},
): {
	tool: string;
	input: Record<string, unknown>;
	sessionRules: string[] | null;
} {
	let tool = toolName;
	let sessionRules: string[] | null = null;
	if (toolName === "run_command") {
		const cmd = str(args.CommandLine)?.trim() ?? null;
		if (cmd && cmd.length <= 160 && !/[\n\r;|&`$`<>]/.test(cmd))
			sessionRules = [`command(${cmd})`];
	} else if (toolName === "call_mcp_tool") {
		const s = str(args.ServerName);
		const t = str(args.ToolName);
		if (s && t) {
			tool = `mcp__${s}__${t}`;
			sessionRules = [`mcp(${s}/${t})`];
		}
	} else if (ANTIGRAVITY_EDIT_TOOLS.has(toolName)) {
		const p = antigravityToolPath(args);
		if (p && isPathInsideWorkspaces(p, opts.workspacePaths ?? [], opts.cwd))
			sessionRules = [toolName];
	} else if (ANTIGRAVITY_READ_TOOLS.has(toolName)) {
		const p = antigravityToolPath(args);
		if (p) sessionRules = [`${toolName}(${p})`];
	}
	return { tool, input: args, sessionRules };
}
