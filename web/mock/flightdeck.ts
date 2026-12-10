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
import { badRequest, json, jsonBody, notFound } from "./http.ts";
import { refresh, streams } from "./sse.ts";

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

function seedMockFlightDeck() {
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
			{
				id: "t_mutex",
				laneSlug: "auth-rollout",
				title: "Wrap refresh() in Mutex lock",
				description:
					"Prevent duplicate token refresh races across concurrent calls.",
				status: "done",
				priority: 20,
				deps: [],
				files: ["src/auth/refresh.ts"],
				ownerId: "claude:auth-1",
				ownerName: "apparish-auth",
				leaseUntil: null,
				attempts: 1,
				maxAttempts: 3,
				result: "Merged commit 9b7e4d2",
				error: null,
				createdAt: now - 3_500_000,
				updatedAt: now - 900_000,
			},
			{
				id: "t_verify",
				laneSlug: "auth-rollout",
				title: "Run adversarial concurrency check",
				description: "Verify zero session revival during simultaneous logout.",
				status: "claimed",
				priority: 10,
				deps: ["t_mutex"],
				files: ["test/auth-refresh.test.ts"],
				ownerId: "codex:app-1",
				ownerName: "codex@apparish",
				leaseUntil: now + 240_000,
				attempts: 1,
				maxAttempts: 3,
				result: null,
				error: null,
				createdAt: now - 3_400_000,
				updatedAt: now - 180_000,
			},
			{
				id: "t_docs",
				laneSlug: "auth-rollout",
				title: "Update security runbook",
				description: null,
				status: "pending",
				priority: 0,
				deps: ["t_verify"],
				files: ["docs/security.md"],
				ownerId: null,
				ownerName: null,
				leaseUntil: null,
				attempts: 0,
				maxAttempts: 3,
				result: null,
				error: null,
				createdAt: now - 3_300_000,
				updatedAt: now - 3_300_000,
			},
		],
	});
	mockSchedules.set("sched_monitor", {
		id: "sched_monitor",
		name: "Swarm Monitor Heartbeat",
		kind: "heartbeat",
		expr: null,
		intervalSec: 120,
		target: "lane:auth-rollout",
		prompt: "Reclaim expired leases and nudge stalled workers.",
		skipIfBusy: true,
		status: "active",
		nextRunAt: now + 90_000,
		lastRunAt: now - 30_000,
		lastStatus: "ok",
		lastError: null,
		createdBy: "user:you",
		createdAt: now - 1_800_000,
		updatedAt: now - 30_000,
	});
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

export const mockHitl = new Map<string, HitlRequestInfo>();
export const guardrailsState = { rules: [] as CommandRule[] };
function seedMockHitlAndGuardrails() {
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
	const a0 = pick(0);
	const a1 = pick(1);
	const a2 = pick(2);
	mockHitl.set("hitl_choices", {
		id: "hitl_choices",
		messageId: "m_hitl_1",
		agentId: a0.id,
		agentName: a0.name,
		kind: "choices",
		title: "Choose event store backend",
		body: "Select the durable queue persistence engine for worker task replay.",
		payload: {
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
		status: "pending",
		answer: null,
		createdAt: now - 180_000,
		answeredAt: null,
	});
	mockHitl.set("hitl_visual", {
		id: "hitl_visual",
		messageId: "m_hitl_2",
		agentId: a1.id,
		agentName: a1.name,
		kind: "visual",
		title: "Preview DAG Rollout Architecture",
		body: "Review the proposed swarm lane flow before I create tasks.",
		payload: {
			kind: "visual",
			title: "Preview DAG Rollout Architecture",
			format: "html",
			content:
				"<h3>Swarm DAG Pipeline</h3><p>Schema migration -> API Mutex -> Web UI -> E2E Matrix</p><ul><li><strong>Zero overlaps:</strong> distinct owned files per worker</li><li><strong>Lease TTL:</strong> 300s auto-reclaim</li></ul>",
		},
		status: "pending",
		answer: null,
		createdAt: now - 120_000,
		answeredAt: null,
	});
	mockHitl.set("hitl_secret", {
		id: "hitl_secret",
		messageId: "m_hitl_3",
		agentId: a2.id,
		agentName: a2.name,
		kind: "secret",
		title: "Secret: STRIPE_TEST_KEY",
		body: "Need sandbox API key to run checkout integration tests.",
		payload: {
			kind: "secret",
			title: "Secret: STRIPE_TEST_KEY",
			name: "STRIPE_TEST_KEY",
			envVar: "STRIPE_TEST_KEY",
			reason: "Run checkout integration tests against Stripe sandbox",
			ttlSec: 300,
		},
		status: "pending",
		answer: null,
		createdAt: now - 60_000,
		answeredAt: null,
	});
}
seedMockHitlAndGuardrails();

export {
	mockLanes,
	mockScheduleRuns,
	mockSchedules,
	mockWorkflowRuns,
	mockWorkflows,
	seedMockFlightDeck,
	seedMockHitlAndGuardrails,
	summarizeLane,
};

export async function handleFlightDeckRoutes(ctx: {
	req: Request;
	path: string;
	seg: string[];
	q: URLSearchParams;
	GET: boolean;
	POST: boolean;
	PUT: boolean;
	requireActing: (
		req: Request,
		op: string,
		target: { agent?: string; machine?: string },
		params: unknown,
		assertion: unknown,
	) => Promise<void>;
}): Promise<Response | null> {
	const { req, path, seg, q, GET, POST, PUT, requireActing } = ctx;
	if (seg[0] === "lanes") {
		if (GET && seg.length === 1) {
			const includeArchived = q.get("archived") === "1";
			const items = [...mockLanes.values()]
				.filter((x) => includeArchived || !x.lane.archivedAt)
				.map(summarizeLane);
			return json({ items });
		}
		if (GET && seg.length === 2) {
			const s = mockLanes.get(seg[1]!);
			if (!s) throw notFound(`No lane lane:${seg[1]}.`);
			const d: LaneDetail = { lane: summarizeLane(s), tasks: s.tasks };
			return json(d);
		}
		if (POST && seg.length === 1) {
			const body = (await jsonBody(req)) as Record<string, unknown>;
			const { assertion, ...params } = body;
			await requireActing(
				req,
				"lanes.manage",
				{},
				{ action: "create", ...params },
				assertion,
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
					roomSlug:
						typeof params.roomSlug === "string" ? params.roomSlug : null,
					createdBy: "user:you",
					createdAt: now,
					updatedAt: now,
					archivedAt: null,
				},
				tasks: [],
			};
			mockLanes.set(slug, state);
			return json({ lane: summarizeLane(state), tasks: state.tasks });
		}
		if (POST && seg.length === 3 && seg[2] === "tasks") {
			const s = mockLanes.get(seg[1]!);
			if (!s) throw notFound(`No lane lane:${seg[1]}.`);
			const body = (await jsonBody(req)) as Record<string, unknown>;
			const { assertion, ...params } = body;
			await requireActing(
				req,
				"lanes.manage",
				{},
				{ action: "add_tasks", slug: seg[1], ...params },
				assertion,
			);
			const rawTasks = Array.isArray(params.tasks) ? params.tasks : [];
			const now = Date.now();
			for (const rt of rawTasks as Record<string, unknown>[]) {
				const id = `t_${(++mockFdSeq).toString(36)}`;
				s.tasks.push({
					id,
					laneSlug: seg[1]!,
					title: String(rt.title ?? "Task"),
					description:
						typeof rt.description === "string" ? rt.description : null,
					status: "pending",
					priority: typeof rt.priority === "number" ? rt.priority : 0,
					deps: Array.isArray(rt.deps) ? rt.deps.map(String) : [],
					files: Array.isArray(rt.files) ? rt.files.map(String) : [],
					ownerId: null,
					ownerName: null,
					leaseUntil: null,
					attempts: 0,
					maxAttempts: 3,
					result: null,
					error: null,
					createdAt: now,
					updatedAt: now,
				});
			}
			s.lane.updatedAt = now;
			return json({ lane: summarizeLane(s), tasks: s.tasks });
		}
		if (POST && seg.length === 4 && seg[1] === "tasks" && seg[3] === "action") {
			const taskId = seg[2]!;
			const body = (await jsonBody(req)) as Record<string, unknown>;
			const { assertion, ...params } = body;
			await requireActing(
				req,
				"lanes.manage",
				{},
				{ taskId, ...params },
				assertion,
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
				return json({ task: t });
			}
			throw notFound(`No task ${taskId}.`);
		}
	}
	if (seg[0] === "schedules") {
		if (GET && seg.length === 1)
			return json({ items: [...mockSchedules.values()] });
		if (GET && seg.length === 2) {
			const s = mockSchedules.get(seg[1]!);
			if (!s) throw notFound(`No schedule ${seg[1]}.`);
			return json({ schedule: s });
		}
		if (GET && seg.length === 3 && seg[2] === "runs") {
			return json({ items: mockScheduleRuns.get(seg[1]!) ?? [] });
		}
		if (POST && seg.length === 1) {
			const body = (await jsonBody(req)) as Record<string, unknown>;
			const { assertion, ...params } = body;
			await requireActing(
				req,
				"schedules.manage",
				{},
				{ action: "create", ...params },
				assertion,
			);
			const now = Date.now();
			const id = `sched_${(++mockFdSeq).toString(36)}`;
			const created: ScheduleInfo = {
				id,
				name: String(params.name ?? "Schedule"),
				kind: params.kind === "cron" ? "cron" : "heartbeat",
				expr: typeof params.expr === "string" ? params.expr : null,
				intervalSec:
					typeof params.intervalSec === "number" ? params.intervalSec : null,
				target: String(params.target ?? "select:role=worker"),
				prompt: String(params.prompt ?? ""),
				skipIfBusy: params.skipIfBusy !== false,
				status: "active",
				nextRunAt: now + 60_000,
				lastRunAt: null,
				lastStatus: null,
				lastError: null,
				createdBy: "user:you",
				createdAt: now,
				updatedAt: now,
			};
			mockSchedules.set(id, created);
			mockScheduleRuns.set(id, []);
			return json({ schedule: created });
		}
		if (POST && seg.length === 3 && seg[2] === "action") {
			const id = seg[1]!;
			const s = mockSchedules.get(id);
			if (!s) throw notFound(`No schedule ${id}.`);
			const body = (await jsonBody(req)) as Record<string, unknown>;
			const { assertion, ...params } = body;
			await requireActing(
				req,
				"schedules.manage",
				{},
				{ id, ...params },
				assertion,
			);
			const now = Date.now();
			if (params.action === "pause") {
				s.status = "paused";
				s.nextRunAt = null;
				s.updatedAt = now;
				return json({ schedule: s });
			}
			if (params.action === "resume") {
				s.status = "active";
				s.nextRunAt = now + 60_000;
				s.updatedAt = now;
				return json({ schedule: s });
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
				return json({ run });
			}
		}
		if (req.method === "DELETE" && seg.length === 2) {
			const id = seg[1]!;
			const body = (await jsonBody(req).catch(() => ({}))) as Record<
				string,
				unknown
			>;
			await requireActing(
				req,
				"schedules.manage",
				{},
				{ action: "delete", id },
				body?.assertion,
			);
			mockSchedules.delete(id);
			mockScheduleRuns.delete(id);
			return json({ ok: true });
		}
	}
	if (seg[0] === "workflows") {
		if (GET && seg.length === 1)
			return json({ items: [...mockWorkflows.values()] });
		if (GET && seg.length === 2 && seg[1] === "runs")
			return json({ items: mockWorkflowRuns });
		if (POST && seg.length === 3 && seg[2] === "run") {
			const name = seg[1]!;
			const w = mockWorkflows.get(name);
			if (!w) throw notFound(`Workflow "${name}" not found.`);
			const body = (await jsonBody(req).catch(() => ({}))) as Record<
				string,
				unknown
			>;
			const { assertion, ...params } = body;
			await requireActing(
				req,
				"workflows.manage",
				{},
				{ name, ...params },
				assertion,
			);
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
			return json({ run });
		}
	}
	if (seg[0] === "hitl") {
		if (GET && seg.length === 1) {
			return json({ items: [...mockHitl.values()] });
		}
		if (GET && seg.length === 3 && seg[2] === "visual") {
			const h = mockHitl.get(seg[1]!);
			if (!h) throw notFound(`No HITL request ${seg[1]}.`);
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
		}
		if (POST && seg.length === 3 && seg[2] === "respond") {
			const h = mockHitl.get(seg[1]!);
			if (!h) throw notFound(`No HITL request ${seg[1]}.`);
			const b = (await jsonBody(req).catch(() => ({}))) as Record<
				string,
				unknown
			>;
			const { assertion, ...params } = b;
			await requireActing(
				req,
				"hitl.respond",
				{},
				{ id: h.id, ...params },
				assertion,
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
			for (const s of streams.values()) if (s.push) refresh(s);
			return json({ request: updated });
		}
		if (POST && seg.length === 3 && seg[2] === "secret") {
			const h = mockHitl.get(seg[1]!);
			if (!h) throw notFound(`No HITL request ${seg[1]}.`);
			if (h.payload.kind !== "secret")
				throw badRequest(`HITL request ${h.id} is not a secret request.`);
			const b = (await jsonBody(req)) as Record<string, unknown>;
			if (typeof b.value !== "string" || !b.value.trim())
				throw badRequest("Secret value cannot be empty.");
			await requireActing(
				req,
				"secrets.release",
				{},
				{ id: h.id },
				b.assertion,
			);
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
			for (const s of streams.values()) if (s.push) refresh(s);
			return json({ request: updated, path: pathOut, expiresAt });
		}
	}
	if (path === "/settings/guardrails") {
		if (GET) return json({ rules: guardrailsState.rules });
		if (PUT) {
			const b = (await jsonBody(req)) as {
				rules?: CommandRule[];
				assertion?: unknown;
			};
			const rules = Array.isArray(b.rules) ? b.rules : [];
			await requireActing(
				req,
				"settings.guardrails",
				{},
				{ rules },
				b.assertion,
			);
			guardrailsState.rules = rules;
			return json({ rules: guardrailsState.rules });
		}
	}
	return null;
}
