import type { Hono } from "hono";
import type {
	AgentLineage,
	LaunchHarness,
	LaunchOptions,
	LaunchParams,
	LaunchRefs,
	LaunchState,
	LaunchStep,
} from "../../src/http/wire.ts";
import { parseLaunchParams } from "../../src/service/launch.ts";
import { agentById, agents, machineByName, makeAgent } from "./data.ts";
import {
	actingBody,
	badRequest,
	notFound,
	type RequireActing,
	rtAdded,
} from "./http.ts";
import { broadcastEvent } from "./sse.ts";

/**
 * The mock's launches (features/launch, src/service/launch.ts): the same
 * routes and params checks, with steps on timers instead of tmux.
 */

const HARNESSES: { id: LaunchHarness; label: string }[] = [
	{ id: "claude", label: "Claude Code" },
	{ id: "codex", label: "Codex" },
	{ id: "opencode", label: "OpenCode" },
	{ id: "pi", label: "pi" },
	{ id: "omp", label: "omp" },
];

const runs = new Map<string, { state: LaunchState; params: LaunchParams }>();
const nonces = new Map<string, string>();
let seq = 0;
let resumedPid = 40_000;

const baseName = (p: string) => p.replace(/\/+$/, "").split("/").pop() || p;
const home = (machine: string) =>
	machine === "studio" ? "/Users/you" : `/home/${machine}`;

function options(machine: string): LaunchOptions {
	const h = home(machine);
	const names = [
		...new Set(
			agents
				.filter((a) => a.machine === machine && a.project)
				.map((a) => a.project!),
		),
	].sort();
	return {
		machineId: machine,
		machine,
		home: h,
		projects: names.map((name, i) => ({
			path: `${h}/Projects/${name}`,
			name,
			agents: agents.filter((a) => a.machine === machine && a.project === name)
				.length,
			lastSeen: Date.now() - i * 60_000,
		})),
		checked: true,
		harnesses: HARNESSES.map((x) => ({
			...x,
			installed: x.id !== "omp",
			...(x.id === "codex"
				? {
						mode: "acp" as const,
						settings: {
							model: [
								{ value: `${machine}-model`, label: `Model on ${machine}` },
							],
							effort: [{ value: "high", label: "High" }],
						},
					}
				: {}),
		})),
	};
}

function refs(cwd: string): LaunchRefs {
	if (cwd.includes("plain-folder"))
		return { root: null, current: null, branches: [] };
	return {
		root: cwd,
		current: "main",
		branches: [
			{ name: "main", remote: false },
			{ name: "release/2.0", remote: false },
			{ name: "fix/flaky-login", remote: false },
			{ name: "origin/main", remote: true },
		],
	};
}

function setState(id: string, patch: Partial<LaunchState>) {
	const r = runs.get(id);
	if (!r || r.state.step === "done" || r.state.step === "failed") return;
	r.state = { ...r.state, ...patch, updatedAt: Date.now() };
	broadcastEvent("launch", r.state);
}

function advance(id: string, stepMs: number) {
	const r = runs.get(id);
	if (!r) return;
	const s = r.state;
	const next = (step: LaunchStep, patch: Partial<LaunchState> = {}) =>
		setTimeout(() => {
			setState(id, { step, ...patch });
			advance(id, stepMs);
		}, stepMs);
	switch (s.step) {
		case "worktree":
			return next("starting");
		case "starting":
			if (r.params.cwd.includes("auth-required") && !r.params.native)
				return next("failed", {
					error:
						"Managed ACP needs sign-in. Your first message is still in the draft.",
					nativeFallback: true,
				});
			if (
				(r.params.model && r.params.model !== `${s.machine}-model`) ||
				(r.params.effort && r.params.effort !== "high")
			)
				return next("failed", {
					error:
						"The provider refused first-turn settings; your message was not sent.",
				});
			if (r.params.cwd.includes("fail"))
				return next("failed", {
					error: `${HARNESSES.find((h) => h.id === s.harness)?.label} exited: command not found`,
				});
			return next("waiting");
		case "waiting": {
			if (r.params.cwd.includes("trust") && !s.detail?.startsWith("answered"))
				return next("terminal", {
					detail: "Waiting in the terminal: folder trust",
				});
			const m = machineByName.get(s.machine)!;
			const project = baseName(s.cwd);
			const parent = r.params.parentAgentId
				? agentById.get(r.params.parentAgentId)
				: undefined;
			const lineage: AgentLineage | undefined = r.params.parentAgentId
				? {
						parentId: r.params.parentAgentId,
						parentName: parent?.name ?? r.params.parentAgentId,
						kind: r.params.lineageKind ?? "spawn",
					}
				: undefined;
			const a = makeAgent(m, project, {
				harness: s.harness,
				...(r.params.resumeSessionId && s.harness === "pi"
					? { id: `pi:pid:${resumedPid++}` }
					: {}),
				name: r.params.name ?? `${s.harness}@${project}`,
				status: "idle",
				lastActive: Date.now(),
				statusSince: Date.now(),
				branch: s.branch ?? "main",
				activity: null,
				pr: null,
				worktree: null,
				...(lineage ? { lineage } : {}),
			});
			rtAdded.add(a);
			setState(id, { agentId: a.id, detail: null });
			return next(r.params.prompt ? "sending" : "done");
		}
		case "sending":
			return next("done", { sent: true });
	}
}

export function mountLaunchRoutes(
	app: Hono,
	requireActing: RequireActing,
	local: string,
	stepMs = Number(process.env.PULSAR_MOCK_LAUNCH_MS ?? 600),
) {
	const machineOf = (m: string) => {
		const name = m === "local" || m === "auto" ? local : m;
		if (!machineByName.get(name)) throw notFound(`no machine ${m}`);
		return name;
	};

	app.get("/launch/env-files", (c) => {
		const cwd = c.req.query("cwd") ?? "";
		return c.json({
			envFiles:
				!cwd || cwd.includes("plain-folder") ? [] : [".env", ".env.local"],
		});
	});

	app.get("/machines/:m/projects", (c) =>
		c.json(options(machineOf(c.req.param("m")))),
	);

	app.get("/machines/:m/refs", (c) => {
		machineOf(c.req.param("m"));
		const cwd = c.req.query("cwd");
		if (!cwd) throw badRequest("cwd: required");
		return c.json(refs(cwd));
	});

	app.get("/launches/receipt", (c) => {
		const id = nonces.get(c.req.query("nonce") ?? "");
		return c.json({ launch: (id && runs.get(id)?.state) || null });
	});

	app.get("/launches/*", (c) => {
		const id = decodeURIComponent(c.req.path.slice("/api/v1/launches/".length));
		const r = runs.get(id);
		if (!r) throw notFound("no such launch");
		return c.json(r.state);
	});

	app.post("/__mock/launch/answer", (c) => {
		for (const r of runs.values())
			if (r.state.step === "terminal") {
				setState(r.state.id, { step: "waiting", detail: "answered" });
				advance(r.state.id, stepMs);
			}
		return c.json({ ok: true });
	});

	app.post("/agents/launch", async (c) => {
		const body = (await c.req.json().catch(() => null)) as {
			machine?: string;
			params?: unknown;
			assertion?: unknown;
		} | null;
		if (!body || typeof body !== "object" || Array.isArray(body))
			throw badRequest("the body must be an object");
		const machine = body.machine ? machineOf(body.machine) : local;
		await requireActing(
			c.req.raw,
			"agents.launch",
			machine === local ? {} : { machine },
			body.params ?? null,
			body.assertion,
		);
		// Acting check passes before validating params if using actingBody; handle explicitly above.
		void actingBody;
		const p = parseLaunchParams(body.params);
		const held = nonces.get(p.nonce);
		if (held && runs.has(held)) return c.json(runs.get(held)!.state);
		if (p.cwd.includes("missing"))
			throw notFound(`no folder ${p.cwd} on ${machine}`);
		const localId = `l${(seq++).toString(36)}`;
		const id = machine === local ? localId : `${machine}/${localId}`;
		const cwd = p.cwd.startsWith("~") ? home(machine) + p.cwd.slice(1) : p.cwd;
		const branch =
			p.workspace === "worktree"
				? (p.branch ?? `pulsar/${p.harness}-${localId}`)
				: null;
		const now = Date.now();
		const state: LaunchState = {
			id,
			machineId: machine,
			machine,
			harness: p.harness,
			cwd: branch ? `${cwd}-${branch.replace(/[^A-Za-z0-9._-]+/g, "-")}` : cwd,
			branch,
			step: branch ? "worktree" : "starting",
			detail: null,
			error: null,
			agentId: null,
			session: `pulsar-${localId}`,
			prompt: !!p.prompt,
			sent: false,
			startedAt: now,
			updatedAt: now,
		};
		runs.set(id, { state, params: p });
		nonces.set(p.nonce, id);
		broadcastEvent("launch", state);
		advance(id, stepMs);
		return c.json(state);
	});
}
