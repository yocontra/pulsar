import type { Hono } from "hono";
import { builtinsFor } from "../../src/harnesses/builtins.ts";
import type * as W from "../../src/http/wire.ts";
import { MODES, parseCommand } from "../../src/service/controls.ts";
import { splitAddress } from "../../src/service/pool.ts";
import { addrAgent } from "./git.ts";
import {
	act,
	agentOr404,
	badRequest,
	jsonBody,
	notFound,
	requireActing,
} from "./http.ts";
import { issueDetails } from "./issues.ts";
import { queueAct, queueList } from "./queue.ts";
import { codexPlans, refreshAllStreams } from "./sse.ts";
import { subagentById } from "./subagents.ts";

type AgentRow = { id: string; harness: string; yolo?: boolean };
const modeOf = new Map<string, string>();
const yoloOf = new Map<string, boolean>();
export const ranCommands: Array<{ agent: string; line: string }> = [];
const NOT_IN_TMUX = new Set(["cursor", "copilot"]);
const CUSTOM: W.CommandEntry[] = JSON.parse(
	`[{"name":"ship","description":"Tag and ship a release","source":"project","args":"<version>"},{"name":"standup","description":"Write my standup from today's commits","source":"user"},{"name":"gh:review","description":"Review a PR the way reviewers will","source":"plugin","skill":true,"plugin":"gh","args":"[pr]"},{"name":"humanizer","description":"Rewrite text so it reads as written by a person","source":"user","skill":true}]`,
);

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
		...(!runnable && {
			reason:
				"The agent does not run in tmux, so Pulsar cannot reach its terminal.",
		}),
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
			detail:
				"The agent does not run in tmux, so Pulsar cannot reach its terminal.",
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
	app.post("/agents/:id/controls/plan", async (c) => {
		const raw = c.req.param("id");
		const a = agentOr404(localId(raw));
		const { planId } = await act<{ planId?: unknown }>(
			c,
			"agents.plan",
			{ agent: raw },
			{
				params: (p) => {
					if (typeof p.planId !== "string")
						throw badRequest("planId must be a string");
					return { planId: p.planId };
				},
			},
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
			const childCommand = child?.canCommands && ep === "command";
			const a = childCommand ? null : agentOr404(path);
			const key = ep === "mode" ? "mode" : "line";
			const params = await act(
				c,
				`agents.${ep}`,
				{ agent: raw },
				{
					params: (p) => {
						if (typeof p[key] !== "string")
							throw badRequest(`${key} must be a string`);
						return { [key]: p[key] };
					},
				},
			);
			const value = params[key] as string;
			if (childCommand) {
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
