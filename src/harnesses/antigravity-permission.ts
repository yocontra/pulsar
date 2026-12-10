import { readFile } from "node:fs/promises";
import { homedir } from "node:os";
import { isAbsolute, join, relative, resolve } from "node:path";

/** Read-only / planning / orchestration built-ins that never prompt in Antigravity. */
export const ALWAYS_SAFE_ANTIGRAVITY_TOOLS = new Set([
	"list_dir",
	"find_by_name",
	"grep_search",
	"view_file_outline",
	"view_code_item",
	"search_web",
	"read_url_content",
	"update_steps",
	"ask_question",
	"enter_plan_mode",
	"exit_plan_mode",
	"manage_task",
	"manage_subagents",
	"invoke_subagent",
	"define_subagent",
	"send_message",
	"schedule",
	"swarm",
	"list_resources",
	"read_resource",
	"task_boundary",
	"notify_user",
	"command_status",
	"send_command_input",
	"read_terminal",
]);

export const ANTIGRAVITY_EDIT_TOOLS = new Set([
	"write_file",
	"edit_file",
	"write_to_file",
	"replace_file_content",
	"multi_replace_file_content",
]);

export const ANTIGRAVITY_READ_TOOLS = new Set(["read_file", "view_file"]);

export interface AntigravityPermissionSettings {
	allow: string[];
	deny: string[];
	ask: string[];
	allowNonWorkspaceAccess: boolean;
}

const str = (v: unknown) => (typeof v === "string" && v ? v : null);

function strList(v: unknown): string[] {
	if (!Array.isArray(v)) return [];
	return v.filter((item): item is string => typeof item === "string" && !!item);
}

async function readJsonFile(
	path: string,
): Promise<Record<string, unknown> | null> {
	try {
		const raw = await readFile(path, "utf8");
		const parsed = JSON.parse(raw);
		return parsed && typeof parsed === "object" && !Array.isArray(parsed)
			? (parsed as Record<string, unknown>)
			: null;
	} catch {
		return null;
	}
}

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
		...(opts.workspacePaths ?? []),
		...(opts.cwd ? [opts.cwd] : []),
	].filter(Boolean);
	const uniqueRoots = [...new Set(roots.map((r) => resolve(r)))];
	const files = [
		join(home, ".gemini", "antigravity-cli", "settings.json"),
		...uniqueRoots.flatMap((root) => [
			join(root, ".gemini", "settings.json"),
			join(root, ".agents", "settings.json"),
		]),
	];
	const docs = await Promise.all(files.map((file) => readJsonFile(file)));
	for (const doc of docs) {
		if (!doc) continue;
		if (typeof doc.allowNonWorkspaceAccess === "boolean")
			out.allowNonWorkspaceAccess = doc.allowNonWorkspaceAccess;
		const perms = doc.permissions;
		if (perms && typeof perms === "object" && !Array.isArray(perms)) {
			const rec = perms as Record<string, unknown>;
			out.allow.push(...strList(rec.allow));
			out.deny.push(...strList(rec.deny));
			out.ask.push(...strList(rec.ask));
		}
	}
	return out;
}

function globMatch(pattern: string, value: string): boolean {
	const escaped = pattern.replace(/[.+?^${}()|[\]\\]/g, "\\$&");
	const regex = new RegExp(`^${escaped.replaceAll("*", ".*")}$`);
	return regex.test(value);
}

export function antigravityToolPath(
	args: Record<string, unknown>,
): string | null {
	return (
		str(args.Path) ??
		str(args.TargetFile) ??
		str(args.AbsolutePath) ??
		str(args.path) ??
		str(args.file_path)
	);
}

function mcpTarget(
	toolName: string,
	args: Record<string, unknown>,
): string | null {
	if (toolName === "call_mcp_tool") {
		const server = str(args.ServerName);
		const tool = str(args.ToolName);
		return server && tool ? `${server}/${tool}` : null;
	}
	if (toolName.startsWith("mcp__")) {
		const rest = toolName.slice("mcp__".length);
		const idx = rest.indexOf("__");
		if (idx > 0) return `${rest.slice(0, idx)}/${rest.slice(idx + 2)}`;
	}
	return null;
}

/** Evaluates one Antigravity permission rule against a tool call or normalized approval. */
export function matchesAntigravityRule(
	rule: string,
	toolName: string,
	args: Record<string, unknown>,
): boolean {
	const trimmed = rule.trim();
	if (!trimmed) return false;
	const paren = trimmed.indexOf("(");
	if (paren < 0) return trimmed === toolName;
	if (!trimmed.endsWith(")")) return false;
	const kind = trimmed.slice(0, paren).trim();
	const pattern = trimmed.slice(paren + 1, -1);
	if (!kind || !pattern) return false;

	if (kind === "command") {
		if (toolName !== "run_command") return false;
		const cmd = (str(args.CommandLine) ?? str(args.command) ?? "").trim();
		if (!cmd) return false;
		if (globMatch(pattern, cmd)) return true;
		if (pattern.endsWith(" *")) {
			const prefix = pattern.slice(0, -2);
			if (cmd === prefix) return true;
		}
		return false;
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
	if (settings.deny.some((r) => matchesAntigravityRule(r, toolName, args)))
		return { prompt: false, reason: "denied-by-rule" };
	if (mode === "auto") return { prompt: false, reason: "auto-mode" };
	if (settings.ask.some((r) => matchesAntigravityRule(r, toolName, args)))
		return { prompt: true, reason: "ask-rule" };
	if (settings.allow.some((r) => matchesAntigravityRule(r, toolName, args)))
		return { prompt: false, reason: "allowed-by-rule" };
	if (ALWAYS_SAFE_ANTIGRAVITY_TOOLS.has(toolName))
		return { prompt: false, reason: "safe-tool" };

	if (ANTIGRAVITY_READ_TOOLS.has(toolName)) {
		const path = antigravityToolPath(args);
		if (
			!path ||
			settings.allowNonWorkspaceAccess ||
			isPathInsideWorkspaces(path, workspacePaths, cwd)
		)
			return { prompt: false, reason: "workspace-read" };
		return { prompt: true, reason: "non-workspace-read" };
	}

	if (ANTIGRAVITY_EDIT_TOOLS.has(toolName)) {
		const path = antigravityToolPath(args);
		if (
			mode === "accept-edits" &&
			path &&
			isPathInsideWorkspaces(path, workspacePaths, cwd)
		)
			return { prompt: false, reason: "accept-edits" };
		return { prompt: true, reason: "edit" };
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
	if (toolName === "run_command") {
		const cmd = str(args.CommandLine)?.trim() ?? null;
		const singleCmd =
			cmd && cmd.length <= 160 && !/[\n\r;|&`$`<>]/.test(cmd)
				? [`command(${cmd})`]
				: null;
		return { tool: "run_command", input: args, sessionRules: singleCmd };
	}
	if (toolName === "call_mcp_tool") {
		const server = str(args.ServerName);
		const tool = str(args.ToolName);
		if (server && tool) {
			return {
				tool: `mcp__${server}__${tool}`,
				input: args,
				sessionRules: [`mcp(${server}/${tool})`],
			};
		}
		return { tool: "call_mcp_tool", input: args, sessionRules: null };
	}
	if (ANTIGRAVITY_EDIT_TOOLS.has(toolName)) {
		const path = antigravityToolPath(args);
		const inside =
			path !== null &&
			isPathInsideWorkspaces(path, opts.workspacePaths ?? [], opts.cwd);
		return {
			tool: toolName,
			input: args,
			sessionRules: inside ? [toolName] : null,
		};
	}
	if (ANTIGRAVITY_READ_TOOLS.has(toolName)) {
		const path = antigravityToolPath(args);
		return {
			tool: toolName,
			input: args,
			sessionRules: path ? [`${toolName}(${path})`] : null,
		};
	}
	return { tool: toolName, input: args, sessionRules: null };
}
