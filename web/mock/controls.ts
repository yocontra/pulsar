import type { Hono } from "hono";
import { builtinsFor } from "../../src/harnesses/builtins.ts";
import type * as W from "../../src/http/wire.ts";
import { MODES, parseCommand } from "../../src/service/controls.ts";
import { splitAddress } from "../../src/service/pool.ts";
import type { MockAgent } from "./data.ts";
import { addrAgent } from "./git.ts";
import {
	act,
	agentOr404,
	badRequest,
	jsonBody,
	notFound,
	requireActing,
} from "./http.ts";
import { queueAct, queueList } from "./queue.ts";
import { codexPlans, refreshAllStreams } from "./sse.ts";
import { subagentById } from "./subagents.ts";

type AgentRow = { id: string; harness: string; yolo?: boolean };
const modeOf = new Map<string, string>();
const yoloOf = new Map<string, boolean>();
export const ranCommands: Array<{ agent: string; line: string }> = [];
const NOT_IN_TMUX = new Set(["cursor", "copilot"]);
const NO_TMUX_MSG =
	"The agent does not run in tmux, so Pulsar cannot reach its terminal.";
const CUSTOM: W.CommandEntry[] = JSON.parse(
	`[{"name":"ship","description":"Tag and ship a release","source":"project","args":"<version>"},{"name":"standup","description":"Write my standup from today's commits","source":"user"},{"name":"gh:review","description":"Review a PR the way reviewers will","source":"plugin","skill":true,"plugin":"gh","args":"[pr]"},{"name":"humanizer","description":"Rewrite text so it reads as written by a person","source":"user","skill":true}]`,
);

let issueMode: "ok" | "logged_out" | "not_found" = "ok";
const ISSUES: Record<number, Omit<W.IssueInfo, "number">> = {
	1378: {
		title: "Token refresh races with logout",
		state: "open",
		stateReason: null,
		url: "https://github.com/acme/apparish/issues/1378",
		labels: [
			{ name: "bug", color: "d73a4a" },
			{ name: "auth", color: "0e8a16" },
			{ name: "good first issue", color: "7057ff" },
		],
		assignees: ["octo", "mona"],
		author: "reporter",
		truncated: true,
		updatedAt: "2026-11-20T10:00:00Z",
		body: "When a refresh is in flight and the user logs out, the old token is\nwritten back and the session **comes back to life**.\n\n### Steps\n1. Sign in\n2. Wait for the refresh\n3. Log out during the refresh\n\n```ts\nawait refresh(); // writes the stale token\n```\n\nSee the [auth notes](https://example.com/notes).",
	},
};

export function issueDetails(a: MockAgent, id: string): W.IssueDetails {
	const t = a.tags.find((x) => x.startsWith("issue:"));
	const n = t ? Number(t.slice(6)) : Number.NaN;
	if (!Number.isSafeInteger(n) || n <= 0)
		return { agent: id, number: null, issue: null, reason: "no_issue" };
	const base = {
		agent: id,
		number: n,
		source: a.tags.includes(`branch:fix-${n}`) ? "branch" : "tag",
	} as const;
	if (issueMode === "logged_out")
		return { ...base, issue: null, reason: "gh_logged_out" };
	const known = ISSUES[n];
	return issueMode === "not_found" || !known
		? { ...base, issue: null, reason: "not_found" }
		: { ...base, issue: { number: n, ...known } };
}
export function issueControl(b: { mode?: unknown }) {
	issueMode = b.mode === "logged_out" || b.mode === "not_found" ? b.mode : "ok";
	return { mode: issueMode };
}

export function mockModes(a: AgentRow): W.AgentModes {
	const modes = MODES[a.harness] ?? [];
	const yolo = yoloOf.get(a.id) ?? Boolean(a.yolo);
	const canYolo = !NOT_IN_TMUX.has(a.harness);
	const flags = {
		...(yolo && { yolo: true }),
		...(canYolo && { canYolo: true }),
	};
	if (!modes.length)
		return {
			agentId: a.id,
			modes: [],
			current: null,
			live: false,
			canSwitch: false,
			reason: "This harness has no modes Pulsar can switch.",
			...flags,
		};
	return {
		agentId: a.id,
		modes,
		current: modeOf.get(a.id) ?? modes[0]?.id ?? null,
		live: true,
		canSwitch: true,
		...(a.harness === "opencode"
			? { note: "Switching may not update the terminal view." }
			: {}),
		...flags,
	};
}
export function mockSetYolo(a: AgentRow, enabled: boolean): W.YoloResult {
	yoloOf.set(a.id, enabled);
	a.yolo = enabled;
	return { agentId: a.id, yolo: enabled, approvedPending: 0 };
}
export function mockCommands(a: AgentRow): W.CommandCatalog {
	const runnable = !NOT_IN_TMUX.has(a.harness);
	return {
		agentId: a.id,
		harness: a.harness,
		commands: [
			...(builtinsFor(a.harness, null)?.commands ?? []).map(
				(b): W.CommandEntry => ({
					name: b.name,
					description: b.description,
					source: "builtin",
					...(b.args ? { args: b.args } : {}),
					...(b.dialog ? { dialog: true } : {}),
				}),
			),
			...CUSTOM,
		],
		runnable,
		...(!runnable && { reason: NO_TMUX_MSG }),
	};
}
export function mockSetMode(a: AgentRow, mode: string): W.ControlResult {
	if (!(MODES[a.harness] ?? []).some((m) => m.id === mode))
		return {
			agentId: a.id,
			result: "unsupported",
			via: a.harness,
			detail: `no mode ${mode}`,
		};
	modeOf.set(a.id, mode);
	return { agentId: a.id, result: "ok", via: "tmux", mode };
}
export function mockRun(a: AgentRow, line: string): W.ControlResult {
	if (!parseCommand(line))
		return {
			agentId: a.id,
			result: "failed",
			via: "pulsar",
			detail: "A command is one line: / and a name, then its arguments.",
		};
	if (NOT_IN_TMUX.has(a.harness))
		return {
			agentId: a.id,
			result: "unsupported",
			via: "tmux",
			detail: NO_TMUX_MSG,
		};
	ranCommands.push({ agent: a.id, line });
	return { agentId: a.id, result: "ok", via: "tmux" };
}

export function mountControlRoutes(app: Hono) {
	const localId = (raw: string) => splitAddress(raw)?.localId ?? raw;
	const queueAgent = (raw: string) => {
		if (!subagentById(raw)) addrAgent(raw);
		return raw;
	};
	const strParam = (key: string) => ({
		params: (p: Record<string, unknown>) => {
			if (typeof p[key] !== "string")
				throw badRequest(`${key} must be a string`);
			return { [key]: p[key] as string };
		},
	});
	app.post("/agents/:id/controls/plan", async (c) => {
		const raw = c.req.param("id");
		const a = agentOr404(localId(raw));
		const { planId } = await act<{ planId: string }>(
			c,
			"agents.plan",
			{ agent: raw },
			strParam("planId"),
		);
		if (codexPlans.get(a.id)?.id !== planId || a.approval?.state === "pending")
			return c.json({
				agentId: raw,
				result: "blocked",
				via: "codex-app-server",
				detail: "This plan is no longer available.",
			});
		codexPlans.delete(a.id);
		return c.json({ agentId: raw, result: "ok", via: "codex-app-server" });
	});
	app.get("/agents/:id/modes", (c) => {
		const path = localId(c.req.param("id"));
		const a = agentOr404(path);
		const codexPlan = a.approval?.state !== "pending" && codexPlans.get(path);
		return c.json({ ...mockModes(a), ...(codexPlan ? { codexPlan } : {}) });
	});
	app.get("/agents/:id/commands", (c) => {
		const raw = c.req.param("id");
		const path = localId(raw);
		const child = subagentById(path);
		if (child?.canCommands)
			return c.json({
				agentId: raw,
				harness: child.harness,
				runnable: true,
				commands: [
					{
						name: "child-check",
						source: "agent",
						skill: true,
						description: "Child-only test skill",
					},
				],
			});
		return c.json(mockCommands(agentOr404(path)));
	});
	for (const ep of ["mode", "command"] as const)
		app.post(`/agents/:id/${ep}`, async (c) => {
			const raw = c.req.param("id");
			const path = localId(raw);
			const child = subagentById(path);
			const childCmd = child?.canCommands && ep === "command";
			const a = childCmd ? null : agentOr404(path);
			const key = ep === "mode" ? "mode" : "line";
			const value = (
				await act(c, `agents.${ep}`, { agent: raw }, strParam(key))
			)[key] as string;
			if (childCmd) {
				if (value.trim() !== "/child-check")
					throw badRequest("unknown child command");
				ranCommands.push({ agent: raw, line: value });
				return c.json({ agentId: raw, result: "ok", via: "acp" });
			}
			return c.json(
				ep === "mode" ? mockSetMode(a!, value) : mockRun(a!, value),
			);
		});
	app.post("/agents/:id/yolo", async (c) => {
		const raw = c.req.param("id");
		const a = agentOr404(localId(raw));
		const body = await jsonBody(c.req.raw);
		if (!body || typeof body !== "object" || Array.isArray(body))
			throw badRequest("the body must be an object");
		const { enabled, assertion } = body as Record<string, unknown>;
		if (typeof enabled !== "boolean")
			throw badRequest("enabled must be a boolean");
		if (enabled)
			await requireActing(
				c.req.raw,
				"agents.yolo",
				{ agent: raw },
				{ enabled },
				assertion,
			);
		return c.json(mockSetYolo(a, enabled));
	});
	app.get("/agents/:id/issue", (c) => {
		const raw = c.req.param("id");
		return c.json(issueDetails(addrAgent(raw), raw));
	});
	app.get("/agents/:id/queue", (c) =>
		c.json(queueList(queueAgent(c.req.param("id")))),
	);
	app.post("/agents/:id/queue/:msgId/:action", async (c) => {
		const raw = queueAgent(c.req.param("id"));
		const msgId = c.req.param("msgId");
		const action = c.req.param("action") as "withdraw" | "promote" | "edit";
		if (!["withdraw", "promote", "edit"].includes(action))
			throw notFound("no such endpoint");
		const b = (await jsonBody(c.req.raw)) as {
			body?: unknown;
			assertion?: unknown;
		};
		const r = await queueAct(raw, msgId, action, b?.body, () =>
			requireActing(
				c.req.raw,
				`queue.${action}`,
				{ agent: raw },
				{ messageId: msgId },
				b?.assertion,
			),
		);
		refreshAllStreams();
		return c.json(r);
	});
}
