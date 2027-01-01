import { CODEX_THREAD_ID } from "../harnesses/codex-ident.ts";
import { CodexRpcError } from "../harnesses/codex-rpc.ts";
import type { ControlResult } from "../http/wire.ts";
import { type Agent, isFolderGuess } from "../types.ts";
import type { ControlPorts } from "./controls.ts";

export const CODEX_NATIVE_COMMANDS: ReadonlySet<string> = new Set([
	"rename",
	"compact",
	"goal",
	"plan",
	"review",
	"fork",
	"archive",
	"ps",
	"stop",
	"status",
	"usage",
	"mcp",
]);

type CodexThreadInfo = {
	id: string;
	name?: string | null;
	parentThreadId?: string | null;
	status?: { type?: string };
	model?: string | null;
	reasoningEffort?: string | null;
	cwd?: string | null;
};

const obj = (v: unknown): Record<string, unknown> =>
	v && typeof v === "object" && !Array.isArray(v)
		? (v as Record<string, unknown>)
		: {};

const clip = (s: string, max = 3000) =>
	s.length > max ? `${s.slice(0, max - 1)}…` : s;

export async function codexLiveThread(
	agent: Agent,
	ports: ControlPorts,
): Promise<CodexThreadInfo | null> {
	const threadId = agent.sessionId;
	if (
		agent.harness !== "codex" ||
		!threadId ||
		!CODEX_THREAD_ID.test(threadId) ||
		agent.id !== `codex:${threadId}` ||
		agent.status === "gone" ||
		agent.meta.subagentOf ||
		agent.meta.acp === "1" ||
		isFolderGuess(agent) ||
		!(await ports.codexReady())
	)
		return null;
	const [read] = (await ports
		.codex([["thread/read", { threadId, includeTurns: false }]])
		.catch(() => [])) as [{ thread?: CodexThreadInfo } | undefined];
	const thread = read?.thread;
	const status = thread?.status?.type;
	if (
		!thread ||
		thread.id !== threadId ||
		thread.parentThreadId ||
		(status !== "idle" && status !== "active")
	)
		return null;
	return thread;
}

export async function codexNativeCommandNames(
	agent: Agent,
	ports: ControlPorts,
): Promise<Set<string>> {
	return (await codexLiveThread(agent, ports))
		? new Set(CODEX_NATIVE_COMMANDS)
		: new Set();
}

function formatGoal(reply: unknown): string {
	const root = obj(reply);
	const goal = obj(root.goal ?? (root.objective ? root : null));
	const objective = typeof goal.objective === "string" ? goal.objective : "";
	if (!objective) return "No active goal.";
	const status = typeof goal.status === "string" ? goal.status : "unknown";
	const parts = [`Goal (${status}): ${objective}`];
	const used = goal.tokensUsed ?? goal.tokens_used;
	const budget = goal.tokenBudget ?? goal.token_budget;
	if (typeof used === "number") {
		parts.push(
			`Tokens: ${used.toLocaleString()}${typeof budget === "number" ? ` / ${budget.toLocaleString()}` : ""}`,
		);
	}
	return clip(parts.join("\n"));
}

function formatTerminals(reply: unknown): string {
	const root = obj(reply);
	const rows = Array.isArray(root.data)
		? root.data
		: Array.isArray(root.terminals)
			? root.terminals
			: [];
	if (!rows.length) return "No running background terminals.";
	const lines = rows.slice(0, 30).map((raw) => {
		const row = obj(raw);
		const id = typeof row.id === "string" ? row.id : "terminal";
		const cmd =
			typeof row.command === "string"
				? row.command
				: typeof row.title === "string"
					? row.title
					: "";
		const status = typeof row.status === "string" ? ` (${row.status})` : "";
		return cmd ? `${id}${status}: ${cmd}` : `${id}${status}`;
	});
	if (rows.length > lines.length)
		lines.push(`Showing ${lines.length} of ${rows.length}.`);
	return clip(lines.join("\n"));
}

function formatRateLimits(reply: unknown): string {
	const root = obj(reply);
	const limits = root.rateLimitsByLimitId ?? root.rateLimits ?? root;
	if (limits && typeof limits === "object") {
		const lines: string[] = [];
		const buckets = Array.isArray(limits)
			? limits
			: Object.values(obj(limits)).filter((v) => v && typeof v === "object");
		for (const raw of buckets) {
			const b = obj(raw);
			const name =
				typeof b.limitId === "string"
					? b.limitId
					: typeof b.name === "string"
						? b.name
						: "";
			const entries: string[] = [];
			for (const key of ["primary", "secondary"] as const) {
				const w = obj(b[key]);
				if (typeof w.usedPercent === "number")
					entries.push(`${key}: ${Math.round(w.usedPercent)}% used`);
			}
			if (entries.length)
				lines.push(
					name ? `${name} — ${entries.join(", ")}` : entries.join(", "),
				);
		}
		if (lines.length) return clip(lines.join("\n"));
	}
	try {
		return clip(JSON.stringify(reply, null, 2));
	} catch {
		return "Rate limits loaded.";
	}
}

function formatMcpServers(reply: unknown): string {
	const root = obj(reply);
	const rows = Array.isArray(root.data)
		? root.data
		: Array.isArray(root.servers)
			? root.servers
			: [];
	if (!rows.length) return "No MCP servers configured.";
	const lines = rows.slice(0, 40).map((raw) => {
		const s = obj(raw);
		const name =
			typeof s.name === "string"
				? s.name
				: typeof s.serverName === "string"
					? s.serverName
					: "server";
		const status =
			typeof s.authStatus === "string"
				? s.authStatus
				: typeof s.status === "string"
					? s.status
					: "configured";
		const tools = Array.isArray(s.tools)
			? s.tools.length
			: s.tools && typeof s.tools === "object"
				? Object.keys(s.tools).length
				: null;
		return `${name}: ${status}${tools !== null ? ` (${tools} tools)` : ""}`;
	});
	if (rows.length > lines.length)
		lines.push(`Showing ${lines.length} of ${rows.length}.`);
	return clip(lines.join("\n"));
}

function formatStatus(thread: CodexThreadInfo): string {
	const lines = [
		thread.name ? `Name: ${thread.name}` : null,
		`Status: ${thread.status?.type ?? "unknown"}`,
		thread.model ? `Model: ${thread.model}` : null,
		thread.reasoningEffort ? `Effort: ${thread.reasoningEffort}` : null,
		thread.cwd ? `Directory: ${thread.cwd}` : null,
	].filter((l): l is string => l !== null);
	return clip(lines.join("\n"));
}

const IDLE_REQUIRED = new Set(["compact", "plan", "review"]);

export async function runCodexCommand(
	agent: Agent,
	cmd: { name: string; args: string },
	ports: ControlPorts,
	enterPlan: () => Promise<Omit<ControlResult, "agentId">>,
): Promise<Omit<ControlResult, "agentId"> | null> {
	if (!CODEX_NATIVE_COMMANDS.has(cmd.name)) return null;
	const via = "codex-app-server";
	const thread = await codexLiveThread(agent, ports);
	if (!thread) return null;
	const threadId = thread.id;
	const arg = cmd.args.trim();

	if (
		IDLE_REQUIRED.has(cmd.name) &&
		(agent.status === "busy" || thread.status?.type !== "idle")
	) {
		return {
			result: "busy",
			via,
			detail: "Run this command when Codex is idle.",
		};
	}

	try {
		switch (cmd.name) {
			case "rename": {
				if (!arg)
					return { result: "failed", via, detail: "Usage: /rename <name>" };
				await ports.codex([["thread/name/set", { threadId, name: arg }]]);
				return {
					result: "ok",
					via,
					detail: `Renamed thread to ${arg}`,
				};
			}
			case "compact": {
				await ports.codex([["thread/compact/start", { threadId }]]);
				return {
					result: "ok",
					via,
					detail: "Started conversation compaction.",
				};
			}
			case "goal": {
				if (!arg || arg.toLowerCase() === "status") {
					const [res] = await ports.codex([["thread/goal/get", { threadId }]]);
					return { result: "ok", via, detail: formatGoal(res) };
				}
				if (/^(?:clear|stop|off|drop)$/i.test(arg)) {
					await ports.codex([
						["thread/goal/clear", { threadId, origin: "user" }],
					]);
					return { result: "ok", via, detail: "Cleared thread goal." };
				}
				await ports.codex([
					["thread/goal/set", { threadId, objective: arg, origin: "user" }],
				]);
				return { result: "ok", via, detail: `Goal set: ${arg}` };
			}
			case "plan":
				return await enterPlan();
			case "review": {
				const target = arg
					? { type: "custom", instructions: arg }
					: { type: "uncommittedChanges" };
				await ports.codex([["review/start", { threadId, target }]]);
				return { result: "ok", via, detail: "Started code review." };
			}
			case "fork": {
				const [res] = await ports.codex([
					["thread/fork", { threadId, excludeTurns: true }],
				]);
				const root = obj(res);
				const forkedId = obj(root.thread).id ?? root.threadId;
				return {
					result: "ok",
					via,
					detail:
						typeof forkedId === "string" && forkedId
							? `Forked into thread ${forkedId}`
							: "Forked thread.",
				};
			}
			case "archive": {
				await ports.codex([["thread/archive", { threadId }]]);
				return { result: "ok", via, detail: "Archived thread." };
			}
			case "ps": {
				const [res] = await ports.codex([
					["thread/backgroundTerminals/list", { threadId }],
				]);
				return { result: "ok", via, detail: formatTerminals(res) };
			}
			case "stop": {
				await ports.codex([["thread/backgroundTerminals/clean", { threadId }]]);
				return {
					result: "ok",
					via,
					detail: "Stopped background terminals.",
				};
			}
			case "status":
				return { result: "ok", via, detail: formatStatus(thread) };
			case "usage": {
				const [res] = await ports.codex([["account/rateLimits/read", {}]]);
				return { result: "ok", via, detail: formatRateLimits(res) };
			}
			case "mcp": {
				const [res] = await ports.codex([
					["mcpServerStatus/list", { threadId }],
				]);
				return { result: "ok", via, detail: formatMcpServers(res) };
			}
			default:
				return null;
		}
	} catch (e) {
		if (e instanceof CodexRpcError && e.code === -32601)
			return { result: "unsupported", via, detail: e.message };
		return {
			result: "failed",
			via,
			detail: e instanceof Error ? e.message : String(e),
		};
	}
}
