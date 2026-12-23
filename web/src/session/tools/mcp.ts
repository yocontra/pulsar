import {
	mcpName,
	oneLine,
	type ToolKind,
	toolLabel,
} from "../../../../src/transcripts/describe.ts";
import { asStr, pick, rec } from "../../../../src/transcripts/shared.ts";
import { langLabel } from "../../render/highlight.tsx";

const names = new Map(
	Object.entries({
		"context-mode": "Context Mode",
		"claude-in-chrome": "Chrome",
		"aws-mcp": "AWS",
		neon: "Neon",
		posthog: "PostHog",
		github: "GitHub",
		playwright: "Playwright",
		context7: "Context7",
		xcode: "Xcode",
		"xc-mcp": "XC-MCP",
		"codex-apps": "Codex Apps",
	}),
);
const words = (s: string) =>
	toolLabel(s).replace(/\b(sql|api|url|pdf|mcp|id)\b/gi, (m) =>
		m.toUpperCase(),
	);
const target = (a: Record<string, unknown>) =>
	pick(
		a,
		"intent",
		"action_summary",
		"title",
		"query",
		"issue",
		"path",
		"file",
		"source",
		"url",
		"element",
		"description",
		"name",
	);
export function browserStep(value: unknown) {
	const step = rec(value);
	const input = step.input ? rec(step.input) : step;
	const action = asStr(input.action) || asStr(step.name);
	return {
		title: words(action.replace(/^browser_/, "")),
		detail: target(input),
	};
}

export function mcpView(name: string, input: unknown) {
	const m = mcpName(name);
	if (!m) return null;
	const server = m.server
		.replace(/^plugin_(.+)_\1$/i, "$1")
		.replaceAll("_", "-")
		.toLowerCase();
	const provider =
		names.get(server) ??
		(server
			? server
					.split("-")
					.map((s) => s.charAt(0).toUpperCase() + s.slice(1))
					.join(" ")
			: "MCP");
	const a = rec(input);
	const tool = m.tool.toLowerCase();
	const ctx = server === "context-mode";
	const browser = ["browser", "playwright", "claude-in-chrome"].includes(
		server,
	);
	let icon: ToolKind = browser ? "fetch" : "mcp";
	let title = words(m.tool.replace(/^(?:ctx_|browser_|aws___)/, ""));
	let preview = target(a);
	let script: { key: string; code: string; lang: string } | undefined;
	const code = (key: string, lang: string) => {
		const text = asStr(a[key]);
		if (!text) return;
		script = { key, lang, code: text };
		icon = lang === "bash" ? "shell" : "code";
		title =
			lang === "sql"
				? "SQL query"
				: lang === "bash"
					? "Shell command"
					: lang === "text"
						? "Script"
						: `${langLabel(lang)} script`;
		preview = pick(a, "intent", "description", "file") || text;
	};
	if (ctx && /^ctx_execute(?:_file)?$/.test(tool)) {
		const lang = asStr(a.language).toLowerCase();
		code(
			"code",
			lang === "shell"
				? "bash"
				: lang && !Object.hasOwn(Object.prototype, lang)
					? lang
					: "text",
		);
	} else if (tool === "run_sql" || tool === "execute_sql") code("sql", "sql");
	else if (server === "aws-mcp" && tool === "aws___run_script")
		code("code", "python");
	else if (server === "posthog" && tool === "exec") {
		code("command", "text");
		title = "Run command";
		preview = asStr(a.command) || preview;
	} else if (browser && tool === "computer")
		title = browserStep(a).title || title;
	else if (server === "xcode" && tool === "deviceinteractionsynthesize") {
		title = "Device interaction";
		preview = asStr(a.interactionCommand) || preview;
	}
	const batch = ctx && (tool === "ctx_batch" || tool === "ctx_batch_execute");
	const commands = batch && Array.isArray(a.commands) ? a.commands : [];
	const queries =
		ctx && (batch || tool === "ctx_search")
			? (Array.isArray(a.queries) ? a.queries : [a.queries]).filter(
					(q): q is string => typeof q === "string" && !!q,
				)
			: [];
	const steps =
		browser && tool === "browser_batch" && Array.isArray(a.actions)
			? a.actions
			: [];
	if (commands.length) {
		icon = "shell";
		title = `${commands.length} command${commands.length === 1 ? "" : "s"}`;
		preview = asStr(commands[0]) || pick(rec(commands[0]), "label", "command");
	} else if (steps.length) {
		title = `${steps.length} browser action${steps.length === 1 ? "" : "s"}`;
		const first = browserStep(steps[0]);
		preview = first.detail || first.title;
	} else if (queries.length) {
		title = "Search";
		icon = "search";
		preview = queries.join(" · ");
	} else if (ctx && tool.includes("index")) {
		icon = "read";
		title = "Index source";
	} else if (tool.includes("search") || tool === "find") icon = "search";
	return {
		provider,
		title,
		preview: oneLine(preview, 110),
		icon,
		script,
		commands,
		queries,
		steps,
	};
}
