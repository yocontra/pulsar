import type { Hono } from "hono";
import type {
	CommandRule,
	HitlAnswer,
	HitlRequestInfo,
	LaneDetail,
	LaneSummary,
	LaneTaskInfo,
	ScheduleInfo,
	ScheduleRunInfo,
	WorkflowInfo,
	WorkflowRunInfo,
} from "../../src/http/wire.ts";
import { agents } from "./data.ts";
import {
	actingBody,
	badRequest,
	notFound,
	type RequireActing,
} from "./http.ts";
import { refreshAllStreams } from "./sse.ts";

interface MockLaneState {
	lane: Omit<LaneSummary, "counts">;
	tasks: LaneTaskInfo[];
}

const mockLanes = new Map<string, MockLaneState>();
const mockSchedules = new Map<string, ScheduleInfo>();
const mockScheduleRuns = new Map<string, ScheduleRunInfo[]>();
const mockWorkflows = new Map<string, WorkflowInfo>();
let mockWorkflowRuns: WorkflowRunInfo[] = [];
let mockFdSeq = 0;

export const mockHitl = new Map<string, HitlRequestInfo>();
const guardrailsState = { rules: [] as CommandRule[] };

function makeTask(
	laneSlug: string,
	id: string,
	title: string,
	now: number,
	extra: Partial<LaneTaskInfo> = {},
): LaneTaskInfo {
	return {
		id,
		laneSlug,
		title,
		description: null,
		status: "pending",
		priority: 0,
		deps: [],
		files: [],
		ownerId: null,
		ownerName: null,
		leaseUntil: null,
		attempts: 0,
		maxAttempts: 3,
		result: null,
		error: null,
		createdAt: now,
		updatedAt: now,
		...extra,
	};
}

function makeSchedule(
	id: string,
	name: string,
	now: number,
	extra: Partial<ScheduleInfo> = {},
): ScheduleInfo {
	return {
		id,
		name,
		kind: "heartbeat",
		expr: null,
		intervalSec: null,
		target: "select:role=worker",
		prompt: "",
		skipIfBusy: true,
		status: "active",
		nextRunAt: now + 60_000,
		lastRunAt: null,
		lastStatus: null,
		lastError: null,
		createdBy: "user:you",
		createdAt: now,
		updatedAt: now,
		...extra,
	};
}

function summarizeLane(state: MockLaneState): LaneSummary {
	const counts: LaneSummary["counts"] = {
		total: state.tasks.length,
		pending: 0,
		claimed: 0,
		done: 0,
		failed: 0,
		cancelled: 0,
	};
	for (const t of state.tasks) counts[t.status]++;
	return { ...state.lane, counts };
}

export function seedMockFlightDeck() {
	mockLanes.clear();
	mockSchedules.clear();
	mockScheduleRuns.clear();
	mockWorkflows.clear();
	mockWorkflowRuns = [];
	mockFdSeq = 0;
	const now = Date.now();
	mockLanes.set("auth-rollout", {
		lane: {
			slug: "auth-rollout",
			title: "Auth Migration Rollout",
			goal: "Serialize token refresh behind Mutex and validate passkey renewal",
			roomSlug: "swarm-auth-migration",
			createdBy: "user:you",
			createdAt: now - 3_600_000,
			updatedAt: now - 120_000,
			archivedAt: null,
		},
		tasks: [
			makeTask(
				"auth-rollout",
				"t_mutex",
				"Wrap refresh() in Mutex lock",
				now - 3_500_000,
				{
					description:
						"Prevent duplicate token refresh races across concurrent calls.",
					status: "done",
					priority: 20,
					files: ["src/auth/refresh.ts"],
					ownerId: "claude:auth-1",
					ownerName: "apparish-auth",
					attempts: 1,
					result: "Merged commit 9b7e4d2",
					updatedAt: now - 900_000,
				},
			),
			makeTask(
				"auth-rollout",
				"t_verify",
				"Run adversarial concurrency check",
				now - 3_400_000,
				{
					description:
						"Verify zero session revival during simultaneous logout.",
					status: "claimed",
					priority: 10,
					deps: ["t_mutex"],
					files: ["test/auth-refresh.test.ts"],
					ownerId: "codex:app-1",
					ownerName: "codex@apparish",
					leaseUntil: now + 240_000,
					attempts: 1,
					updatedAt: now - 180_000,
				},
			),
			makeTask(
				"auth-rollout",
				"t_docs",
				"Update security runbook",
				now - 3_300_000,
				{
					deps: ["t_verify"],
					files: ["docs/security.md"],
				},
			),
		],
	});
	mockSchedules.set(
		"sched_monitor",
		makeSchedule("sched_monitor", "Swarm Monitor Heartbeat", now - 1_800_000, {
			intervalSec: 120,
			target: "lane:auth-rollout",
			prompt: "Reclaim expired leases and nudge stalled workers.",
			nextRunAt: now + 90_000,
			lastRunAt: now - 30_000,
			lastStatus: "ok",
			updatedAt: now - 30_000,
		}),
	);
	mockScheduleRuns.set("sched_monitor", [
		{
			id: "sr_1",
			scheduleId: "sched_monitor",
			startedAt: now - 30_000,
			finishedAt: now - 29_950,
			status: "ok",
			detail: "pending=1, reclaimed=0",
		},
	]);
	mockWorkflows.set("release-check", {
		name: "release-check",
		path: "~/.local/state/pulsar/workflows/release-check.ts",
		description: "Verify clean git status, test matrix, and build budgets",
		size: 842,
		updatedAt: now - 7_200_000,
	});
	mockWorkflowRuns.push({
		id: "wf_seed1",
		name: "release-check",
		args: {},
		status: "ok",
		exitCode: 0,
		stdout: "release-check: all checks green (0 warnings)\n",
		stderr: "",
		startedAt: now - 600_000,
		finishedAt: now - 598_000,
		triggeredBy: "user:you",
	});
}
seedMockFlightDeck();

export function seedMockHitlAndGuardrails() {
	mockHitl.clear();
	const now = Date.now();
	guardrailsState.rules = [
		{
			id: "gr_rm_rf",
			pattern: "rm -rf /",
			match: "prefix",
			action: "deny",
			reason: "Destructive root deletion blocked",
			enabled: true,
			createdAt: now - 7_200_000,
			updatedAt: now - 7_200_000,
		},
		{
			id: "gr_force_push",
			pattern: "git push --force",
			match: "contains",
			action: "confirm",
			reason: "Requires passkey confirmation before rewriting history",
			enabled: true,
			createdAt: now - 3_600_000,
			updatedAt: now - 3_600_000,
		},
	];
	const free = agents
		.filter(
			(a) =>
				a.machineId === "studio" &&
				a.status !== "offline" &&
				!a.approval &&
				!a.softArchived &&
				!a.needs &&
				!a.name.includes("<"),
		)
		.slice(0, 3);
	const pick = (i: number) =>
		free[i] ?? agents.find((a) => a.status !== "offline" && !a.softArchived)!;
	const hitlItem = (
		i: number,
		id: string,
		messageId: string,
		kind: HitlRequestInfo["kind"],
		title: string,
		body: string,
		payload: HitlRequestInfo["payload"],
		ageMs: number,
	) => {
		const a = pick(i);
		mockHitl.set(id, {
			id,
			messageId,
			agentId: a.id,
			agentName: a.name,
			kind,
			title,
			body,
			payload,
			status: "pending",
			answer: null,
			createdAt: now - ageMs,
			answeredAt: null,
		});
	};
	hitlItem(
		0,
		"hitl_choices",
		"m_hitl_1",
		"choices",
		"Choose event store backend",
		"Select the durable queue persistence engine for worker task replay.",
		{
			kind: "choices",
			title: "Choose event store backend",
			options: [
				{
					id: "sqlite-wal",
					label: "SQLite WAL",
					description: "Single-file WAL with BEGIN IMMEDIATE atomic claims",
					recommended: true,
				},
				{
					id: "postgres",
					label: "PostgreSQL",
					description: "Requires external database daemon",
				},
				{
					id: "jsonl",
					label: "Append-only JSONL",
					description: "Zero schema enforcement",
				},
			],
			multi: false,
			allowCustom: true,
		},
		180_000,
	);
	hitlItem(
		1,
		"hitl_visual",
		"m_hitl_2",
		"visual",
		"Preview DAG Rollout Architecture",
		"Review the proposed swarm lane flow before I create tasks.",
		{
			kind: "visual",
			title: "Preview DAG Rollout Architecture",
			format: "html",
			content:
				"<h3>Swarm DAG Pipeline</h3><p>Schema migration -> API Mutex -> Web UI -> E2E Matrix</p><ul><li><strong>Zero overlaps:</strong> distinct owned files per worker</li><li><strong>Lease TTL:</strong> 300s auto-reclaim</li></ul>",
		},
		120_000,
	);
	hitlItem(
		2,
		"hitl_secret",
		"m_hitl_3",
		"secret",
		"Secret: STRIPE_TEST_KEY",
		"Need sandbox API key to run checkout integration tests.",
		{
			kind: "secret",
			title: "Secret: STRIPE_TEST_KEY",
			name: "STRIPE_TEST_KEY",
			envVar: "STRIPE_TEST_KEY",
			reason: "Run checkout integration tests against Stripe sandbox",
			ttlSec: 300,
		},
		60_000,
	);
}
seedMockHitlAndGuardrails();

export function mountFlightDeckRoutes(app: Hono, requireActing: RequireActing) {
	const laneOr404 = (slug: string) => {
		const s = mockLanes.get(slug);
		if (!s) throw notFound(`No lane lane:${slug}.`);
		return s;
	};
	const hitlOr404 = (id: string) => {
		const h = mockHitl.get(id);
		if (!h) throw notFound(`No HITL request ${id}.`);
		return h;
	};

	app.get("/lanes", (c) => {
		const includeArchived = c.req.query("archived") === "1";
		return c.json({
			items: [...mockLanes.values()]
				.filter((x) => includeArchived || !x.lane.archivedAt)
				.map(summarizeLane),
		});
	});

	app.get("/lanes/:slug", (c) => {
		const s = laneOr404(c.req.param("slug"));
		const d: LaneDetail = { lane: summarizeLane(s), tasks: s.tasks };
		return c.json(d);
	});

	app.post("/lanes", async (c) => {
		const params = await actingBody(
			c.req.raw,
			"lanes.manage",
			{},
			requireActing,
			{ params: (p) => ({ action: "create", ...p }) },
		);
		const slug = String(params.slug ?? "")
			.trim()
			.toLowerCase();
		if (!slug) throw badRequest("slug required");
		const now = Date.now();
		const state: MockLaneState = {
			lane: {
				slug,
				title: String(params.title ?? slug),
				goal: typeof params.goal === "string" ? params.goal : null,
				roomSlug: typeof params.roomSlug === "string" ? params.roomSlug : null,
				createdBy: "user:you",
				createdAt: now,
				updatedAt: now,
				archivedAt: null,
			},
			tasks: [],
		};
		mockLanes.set(slug, state);
		return c.json({ lane: summarizeLane(state), tasks: state.tasks });
	});

	app.post("/lanes/:slug/tasks", async (c) => {
		const slug = c.req.param("slug");
		const s = laneOr404(slug);
		const params = await actingBody(
			c.req.raw,
			"lanes.manage",
			{},
			requireActing,
			{ params: (p) => ({ action: "add_tasks", slug, ...p }) },
		);
		const rawTasks = Array.isArray(params.tasks) ? params.tasks : [];
		const now = Date.now();
		for (const rt of rawTasks as Record<string, unknown>[]) {
			s.tasks.push(
				makeTask(
					slug,
					`t_${(++mockFdSeq).toString(36)}`,
					String(rt.title ?? "Task"),
					now,
					{
						description:
							typeof rt.description === "string" ? rt.description : null,
						priority: typeof rt.priority === "number" ? rt.priority : 0,
						deps: Array.isArray(rt.deps) ? rt.deps.map(String) : [],
						files: Array.isArray(rt.files) ? rt.files.map(String) : [],
					},
				),
			);
		}
		s.lane.updatedAt = now;
		return c.json({ lane: summarizeLane(s), tasks: s.tasks });
	});

	app.post("/lanes/tasks/:taskId/action", async (c) => {
		const taskId = c.req.param("taskId");
		const params = await actingBody(
			c.req.raw,
			"lanes.manage",
			{},
			requireActing,
			{ params: (p) => ({ taskId, ...p }) },
		);
		for (const s of mockLanes.values()) {
			const t = s.tasks.find((x) => x.id === taskId);
			if (!t) continue;
			const action = String(params.action ?? "");
			const now = Date.now();
			if (action === "complete") {
				t.status = "done";
				t.result = typeof params.result === "string" ? params.result : "Done";
			} else if (action === "fail") {
				t.status = "failed";
				t.error = typeof params.error === "string" ? params.error : "Failed";
			} else if (action === "requeue") {
				t.status = "pending";
				t.ownerId = null;
				t.ownerName = null;
				t.error = null;
			} else if (action === "cancel") {
				t.status = "cancelled";
			}
			t.updatedAt = now;
			s.lane.updatedAt = now;
			return c.json({ task: t });
		}
		throw notFound(`No task ${taskId}.`);
	});

	app.get("/schedules", (c) => c.json({ items: [...mockSchedules.values()] }));
	app.get("/schedules/:id", (c) => {
		const s = mockSchedules.get(c.req.param("id"));
		if (!s) throw notFound(`No schedule ${c.req.param("id")}.`);
		return c.json({ schedule: s });
	});
	app.get("/schedules/:id/runs", (c) =>
		c.json({ items: mockScheduleRuns.get(c.req.param("id")) ?? [] }),
	);

	app.post("/schedules", async (c) => {
		const params = await actingBody(
			c.req.raw,
			"schedules.manage",
			{},
			requireActing,
			{ params: (p) => ({ action: "create", ...p }) },
		);
		const now = Date.now();
		const id = `sched_${(++mockFdSeq).toString(36)}`;
		const created = makeSchedule(id, String(params.name ?? "Schedule"), now, {
			kind: params.kind === "cron" ? "cron" : "heartbeat",
			expr: typeof params.expr === "string" ? params.expr : null,
			intervalSec:
				typeof params.intervalSec === "number" ? params.intervalSec : null,
			target: String(params.target ?? "select:role=worker"),
			prompt: String(params.prompt ?? ""),
			skipIfBusy: params.skipIfBusy !== false,
		});
		mockSchedules.set(id, created);
		mockScheduleRuns.set(id, []);
		return c.json({ schedule: created });
	});

	app.post("/schedules/:id/action", async (c) => {
		const id = c.req.param("id");
		const s = mockSchedules.get(id);
		if (!s) throw notFound(`No schedule ${id}.`);
		const params = await actingBody(
			c.req.raw,
			"schedules.manage",
			{},
			requireActing,
			{ params: (p) => ({ id, ...p }) },
		);
		const now = Date.now();
		if (params.action === "pause") {
			s.status = "paused";
			s.nextRunAt = null;
			s.updatedAt = now;
			return c.json({ schedule: s });
		}
		if (params.action === "resume") {
			s.status = "active";
			s.nextRunAt = now + 60_000;
			s.updatedAt = now;
			return c.json({ schedule: s });
		}
		if (params.action === "trigger") {
			const run: ScheduleRunInfo = {
				id: `sr_${++mockFdSeq}`,
				scheduleId: id,
				startedAt: now,
				finishedAt: now + 15,
				status: "ok",
				detail: `triggered ${s.target}`,
			};
			s.lastRunAt = now;
			s.lastStatus = "ok";
			s.updatedAt = now;
			mockScheduleRuns.set(id, [run, ...(mockScheduleRuns.get(id) ?? [])]);
			return c.json({ run });
		}
		throw badRequest("unknown schedule action");
	});

	app.delete("/schedules/:id", async (c) => {
		const id = c.req.param("id");
		await actingBody(c.req.raw, "schedules.manage", {}, requireActing, {
			allowEmpty: true,
			params: () => ({ action: "delete", id }),
		});
		mockSchedules.delete(id);
		mockScheduleRuns.delete(id);
		return c.json({ ok: true });
	});

	app.get("/workflows", (c) => c.json({ items: [...mockWorkflows.values()] }));
	app.get("/workflows/runs", (c) => c.json({ items: mockWorkflowRuns }));
	app.post("/workflows/:name/run", async (c) => {
		const name = c.req.param("name");
		if (!mockWorkflows.get(name))
			throw notFound(`Workflow "${name}" not found.`);
		await actingBody(c.req.raw, "workflows.manage", {}, requireActing, {
			allowEmpty: true,
			params: (p) => ({ name, ...p }),
		});
		const now = Date.now();
		const run: WorkflowRunInfo = {
			id: `wf_${++mockFdSeq}`,
			name,
			args: {},
			status: "ok",
			exitCode: 0,
			stdout: `${name}: checks green (${new Date(now).toISOString()})\n`,
			stderr: "",
			startedAt: now,
			finishedAt: now + 20,
			triggeredBy: "user:you",
		};
		mockWorkflowRuns = [run, ...mockWorkflowRuns];
		return c.json({ run });
	});

	app.get("/hitl", (c) => c.json({ items: [...mockHitl.values()] }));
	app.get("/hitl/:id/visual", (c) => {
		const h = hitlOr404(c.req.param("id"));
		const content =
			h.payload.kind === "visual" ? h.payload.content : `<p>${h.body}</p>`;
		const html = `<!doctype html><html><head><meta charset="utf-8"><style>:root{color-scheme:light dark;font-family:-apple-system,sans-serif}body{margin:0;padding:12px;background:#fff;color:#111827}@media(prefers-color-scheme:dark){body{background:#0f172a;color:#e2e8f0}}</style></head><body>${content}</body></html>`;
		return new Response(html, {
			status: 200,
			headers: {
				"Content-Type": "text/html; charset=utf-8",
				"Content-Security-Policy":
					"sandbox allow-scripts; default-src 'none'; style-src 'unsafe-inline'; script-src 'unsafe-inline'; img-src data:; font-src data:;",
				"X-Content-Type-Options": "nosniff",
				"Cache-Control": "no-store",
			},
		});
	});

	app.post("/hitl/:id/respond", async (c) => {
		const h = hitlOr404(c.req.param("id"));
		const params = await actingBody(
			c.req.raw,
			"hitl.respond",
			{},
			requireActing,
			{ allowEmpty: true, params: (p) => ({ id: h.id, ...p }) },
		);
		const answer: HitlAnswer = {
			...(Array.isArray(params.choiceIds)
				? { choiceIds: params.choiceIds.map(String) }
				: {}),
			...(typeof params.text === "string" && params.text.trim()
				? { text: params.text.trim() }
				: {}),
		};
		const updated: HitlRequestInfo = {
			...h,
			status: "answered",
			answer,
			answeredAt: Date.now(),
		};
		mockHitl.set(h.id, updated);
		refreshAllStreams();
		return c.json({ request: updated });
	});

	app.post("/hitl/:id/secret", async (c) => {
		const h = hitlOr404(c.req.param("id"));
		if (h.payload.kind !== "secret")
			throw badRequest(`HITL request ${h.id} is not a secret request.`);
		const b = await actingBody<{ value?: unknown }>(
			c.req.raw,
			"secrets.release",
			{},
			requireActing,
			{
				params: (p) => {
					if (typeof p.value !== "string" || !p.value.trim())
						throw badRequest("Secret value cannot be empty.");
					return { id: h.id };
				},
			},
		);
		void b;
		const expiresAt = Date.now() + (h.payload.ttlSec ?? 300) * 1000;
		const pathOut = `~/.local/state/pulsar/secrets/sec_${h.id}.secret`;
		const updated: HitlRequestInfo = {
			...h,
			status: "answered",
			answer: {
				secretReleased: {
					name: h.payload.name,
					path: pathOut,
					envVar: h.payload.envVar ?? null,
					expiresAt,
				},
			},
			answeredAt: Date.now(),
		};
		mockHitl.set(h.id, updated);
		refreshAllStreams();
		return c.json({ request: updated, path: pathOut, expiresAt });
	});

	app.get("/settings/guardrails", (c) =>
		c.json({ rules: guardrailsState.rules }),
	);
	app.put("/settings/guardrails", async (c) => {
		const b = await actingBody<{ rules?: CommandRule[] }>(
			c.req.raw,
			"settings.guardrails",
			{},
			requireActing,
			{ params: (p) => ({ rules: Array.isArray(p.rules) ? p.rules : [] }) },
		);
		guardrailsState.rules = Array.isArray(b.rules) ? b.rules : [];
		return c.json({ rules: guardrailsState.rules });
	});
}
