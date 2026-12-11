import { createHash } from "node:crypto";
import type { Hono } from "hono";
import type * as W from "../../src/http/wire.ts";
import {
	agents,
	FIX,
	type MockAgent,
	machineByName,
	machines,
	makeAgent,
} from "./data.ts";
import {
	act,
	agentOr404,
	badRequest,
	jsonBody,
	notFound,
	requireSession,
	rtAdded,
	rtTouch,
} from "./http.ts";
import { refreshAllStreams } from "./sse.ts";
import { resetMockTerminals } from "./terminals.ts";
import { logFor } from "./transcript.ts";

let controlPolicy: W.AgentControlPolicy = "confirm";

export const defaultMockIntegrations = (): W.IntegrationsStatus => ({
	llm: {
		configured: false,
		baseUrl: "https://api.openai.com/v1",
		model: "gpt-4o-mini",
		source: "none",
	},
	forges: {
		gh: { installed: true, loggedIn: true },
		glab: { installed: true, loggedIn: true },
		linear: { configured: false, source: "none" },
		jira: { configured: false, baseUrl: null, email: null, source: "none" },
	},
});
export const mockIntegrationsState = { value: defaultMockIntegrations() };

const FORGE_ROWS: [
	string,
	W.ForgeProvider,
	string,
	number | undefined,
	string,
	string,
	string[],
	string,
	string,
	string,
][] = [
	[
		"github:1378",
		"github",
		"#1378",
		1378,
		"Token refresh races with logout",
		"https://github.com/acme/apparish/issues/1378",
		["bug", "auth", "good first issue"],
		"fix/1378-token-refresh-races-with-logout",
		"acme/apparish",
		"When a refresh is in flight and the user logs out, the old token is written back.",
	],
	[
		"gitlab:42",
		"gitlab",
		"!42",
		42,
		"Preserve SSE cursor across reconnects",
		"https://gitlab.com/acme/apparish/-/issues/42",
		["reliability", "sse"],
		"fix/42-preserve-sse-cursor-across-reconnects",
		"acme/apparish",
		"Reconnect resumes from last event sequence rather than re-streaming from byte 0.",
	],
	[
		"linear:ENG-104",
		"linear",
		"ENG-104",
		undefined,
		"Zero-downtime passkey rotation",
		"https://linear.app/acme/issue/ENG-104",
		["security", "passkey"],
		"feat/eng-104-zero-downtime-passkey-rotation",
		"ENG",
		"Allow enrolling a replacement passkey before removing the previous credential.",
	],
	[
		"jira:OPS-88",
		"jira",
		"OPS-88",
		undefined,
		"Audit stale worktree prune metrics",
		"https://acme.atlassian.net/browse/OPS-88",
		["ops", "worktree"],
		"chore/ops-88-audit-stale-worktree-prune-metrics",
		"OPS",
		"Emit counter when linked worktrees are cleaned up on PR merge.",
	],
];
const MOCK_FORGE_ISSUES: W.ForgeIssueItem[] = FORGE_ROWS.map(
	([
		id,
		provider,
		key,
		number,
		title,
		url,
		labels,
		branchSuggestion,
		project,
		body,
	]) => ({
		id,
		provider,
		key,
		...(number !== undefined ? { number } : {}),
		title,
		state: "open",
		url,
		labels,
		branchSuggestion,
		project,
		body,
	}),
);

const makeProfile = (
	id: string,
	name: string,
	extra: Partial<W.AgentProfile> = {},
): W.AgentProfile => ({
	id,
	name,
	harness: null,
	model: null,
	effort: null,
	mode: null,
	worktree: false,
	copyEnv: true,
	tags: [],
	promptPrefix: null,
	setupCmd: null,
	updatedAt: Date.now(),
	...extra,
});
const mockProfiles = new Map<string, W.AgentProfile>(
	[
		makeProfile("prof_implementer", "Implementer", {
			harness: "claude",
			effort: "high",
			worktree: true,
			tags: ["role:implementer"],
			setupCmd: "bun install --frozen-lockfile",
			updatedAt: Date.now() - 86_400_000,
		}),
		makeProfile("prof_verifier", "Adversarial Verifier", {
			harness: "codex",
			effort: "high",
			mode: "plan",
			worktree: true,
			tags: ["role:verifier"],
			promptPrefix: "Review critically and verify edge cases.",
			updatedAt: Date.now() - 43_200_000,
		}),
		makeProfile("prof_quickfix", "Quick Fix", {
			harness: "claude",
			effort: "medium",
			tags: ["role:fixer"],
			updatedAt: Date.now() - 3_600_000,
		}),
	].map((p) => [p.id, p]),
);

const SCRIPTS: W.RepoScript[] = [
	{
		id: "pkg:test",
		source: "package.json",
		name: "test",
		command: "bun test",
		runner: "bun",
	},
	{
		id: "pkg:build",
		source: "package.json",
		name: "build",
		command: "bun run build",
		runner: "bun",
	},
	{
		id: "pkg:check",
		source: "package.json",
		name: "check",
		command: "bun run check",
		runner: "bun",
	},
	{
		id: "make:lint",
		source: "Makefile",
		name: "lint",
		command: "biome check .",
		runner: "make",
	},
];
const mockScriptsFor = (a: MockAgent) =>
	!a.project || a.project.includes("plain-folder") ? [] : SCRIPTS;

const mockCheckpoints = new Map<string, W.TurnCheckpoint[]>();
const mockCommits = new Map<string, W.CommitAttribution[]>();
let mockCpSeq = 10;
const sha1 = (s: string) => createHash("sha1").update(s).digest("hex");

const makeCheckpoint = (
	a: MockAgent,
	id: string,
	filesChanged: number,
	createdAt: number,
	extra: Partial<W.TurnCheckpoint> = {},
): W.TurnCheckpoint => {
	const commitSha = extra.commitSha ?? sha1(`${a.id}:${id}`);
	return {
		id,
		agentId: a.id,
		agentName: a.name,
		repoRoot: a.project ? `~/Projects/${a.project}` : "~/Projects/apparish",
		ref: `refs/pulsar/checkpoints/${a.id.replace(/[:/]/g, "_")}/${id}`,
		commitSha,
		treeSha: sha1(`tree:${commitSha}`),
		filesChanged,
		createdAt,
		...extra,
	};
};
const makeCommit = (
	a: MockAgent,
	sha: string,
	summary: string,
	recordedAt: number,
	eventId?: string,
): W.CommitAttribution => ({
	sha,
	shortSha: sha.slice(0, 7),
	repoRoot: "~/Projects/apparish",
	agentId: a.id,
	agentName: a.name,
	harness: a.harness,
	machine: a.machine,
	branch: a.branch ?? undefined,
	...(eventId ? { eventId } : {}),
	summary,
	recordedAt,
});
const pickCommitEventId = (a: MockAgent) =>
	[...logFor(a).events]
		.reverse()
		.find((e) => e.kind === "text" && e.role === "assistant")?.id ??
	`${a.id}#1`;

export function seedObservatory() {
	mockCheckpoints.clear();
	mockCommits.clear();
	mockCpSeq = 10;
	resetMockTerminals();
	const now = Date.now();
	const codexEvent = pickCommitEventId(FIX.codex);
	const authEvent = pickCommitEventId(FIX.auth);
	const shaC2 = "a4c91e27b3d80f12e9a411c6b78d0e3f5512a9b0";
	const shaC1 = "7e21d049c5a18b34f012e9b8a6c4d2e1f0987654";
	const shaA1 = "c81f3a90d2e41b67a09876543210fedcba987654";
	mockCheckpoints.set(FIX.codex.id, [
		makeCheckpoint(FIX.codex, "cp_codex_2", 3, now - 180_000, {
			eventId: codexEvent,
			label: "After webhook idempotency guard",
			commitSha: shaC2,
			treeSha: "4b825dc642cb6eb9a060e54bf8d69288fbee4904",
		}),
		makeCheckpoint(FIX.codex, "cp_codex_1", 1, now - 600_000, {
			label: "Initial billing audit snapshot",
			commitSha: shaC1,
			treeSha: "9e21d049c5a18b34f012e9b8a6c4d2e1f0987654",
		}),
	]);
	mockCheckpoints.set(FIX.auth.id, [
		makeCheckpoint(FIX.auth, "cp_auth_1", 2, now - 320_000, {
			eventId: authEvent,
			label: "Before mutex refactor",
			commitSha: shaA1,
			treeSha: "d81f3a90d2e41b67a09876543210fedcba987654",
		}),
	]);
	mockCommits.set(FIX.codex.id, [
		makeCommit(
			FIX.codex,
			shaC2,
			"Guard billing webhook retries with idempotency key",
			now - 240_000,
			codexEvent,
		),
		makeCommit(
			FIX.codex,
			shaC1,
			"Add invoice replay regression test",
			now - 540_000,
		),
	]);
	mockCommits.set(FIX.auth.id, [
		makeCommit(
			FIX.auth,
			shaA1,
			"Serialize concurrent token refresh behind Mutex",
			now - 300_000,
			authEvent,
		),
	]);
}

export function mountObservatoryRoutes(app: Hono) {
	app.get("/profiles", (c) => c.json({ items: [...mockProfiles.values()] }));
	app.post("/profiles", async (c) => {
		const b = (await jsonBody(c.req.raw)) as Partial<W.AgentProfile>;
		const name = typeof b.name === "string" ? b.name.trim() : "";
		if (!name) throw badRequest("name: required");
		const id = b.id?.trim() || `prof_${Date.now().toString(36)}`;
		const profile = makeProfile(id, name, {
			harness: b.harness ?? null,
			model: b.model ?? null,
			effort: b.effort ?? null,
			mode: b.mode ?? null,
			worktree: Boolean(b.worktree),
			copyEnv: b.copyEnv ?? true,
			tags: Array.isArray(b.tags) ? b.tags.map(String) : [],
			promptPrefix: b.promptPrefix ?? null,
			setupCmd: b.setupCmd ?? null,
		});
		mockProfiles.set(id, profile);
		return c.json({ profile });
	});
	app.patch("/profiles/:id", async (c) => {
		const existing = mockProfiles.get(c.req.param("id"));
		if (!existing) throw notFound(`No profile ${c.req.param("id")}`);
		const b = (await jsonBody(c.req.raw)) as Partial<W.AgentProfile>;
		const name = typeof b.name === "string" ? b.name.trim() : existing.name;
		if (!name) throw badRequest("name: required");
		const profile: W.AgentProfile = {
			...existing,
			...b,
			id: existing.id,
			name,
			worktree: b.worktree === undefined ? existing.worktree : !!b.worktree,
			copyEnv: b.copyEnv === undefined ? existing.copyEnv : !!b.copyEnv,
			tags: b.tags === undefined ? existing.tags : b.tags.map(String),
			updatedAt: Date.now(),
		};
		mockProfiles.set(existing.id, profile);
		return c.json({ profile });
	});
	app.delete("/profiles/:id", (c) => {
		if (!mockProfiles.delete(c.req.param("id")))
			throw notFound("No such profile");
		return c.json({ ok: true });
	});

	app.get("/forges/issues", (c) => {
		const p = c.req.query("provider") ?? "all";
		const q = (c.req.query("query") ?? c.req.query("q") ?? "")
			.trim()
			.toLowerCase();
		const provider = ["github", "gitlab", "linear", "jira"].includes(p)
			? (p as W.ForgeProvider)
			: null;
		return c.json({
			items: MOCK_FORGE_ISSUES.filter(
				(i) =>
					(!provider || i.provider === provider) &&
					(!q ||
						i.key.toLowerCase().includes(q) ||
						i.title.toLowerCase().includes(q) ||
						i.labels.some((l) => l.toLowerCase().includes(q))),
			),
		});
	});

	app.get("/settings/integrations", (c) => c.json(mockIntegrationsState.value));
	app.post("/settings/integrations", async (c) => {
		const params = await act(c, "settings.integrations");
		const cur = mockIntegrationsState.value;
		const llm = params.llm as
			| {
					baseUrl?: string | null;
					model?: string | null;
					apiKey?: string | null;
					clear?: boolean;
			  }
			| undefined;
		if (llm) {
			cur.llm =
				llm.clear || llm.apiKey === null
					? defaultMockIntegrations().llm
					: {
							configured: Boolean(llm.apiKey) || cur.llm.configured,
							baseUrl: llm.baseUrl ?? cur.llm.baseUrl,
							model: llm.model ?? cur.llm.model,
							source: llm.apiKey || cur.llm.configured ? "file" : "none",
						};
		}
		const forges = params.forges as
			| {
					linearApiKey?: string | null;
					jiraBaseUrl?: string | null;
					jiraEmail?: string | null;
					jiraApiToken?: string | null;
			  }
			| undefined;
		if (forges) {
			if ("linearApiKey" in forges)
				cur.forges.linear = forges.linearApiKey
					? { configured: true, source: "file" }
					: { configured: false, source: "none" };
			if (
				"jiraBaseUrl" in forges ||
				"jiraEmail" in forges ||
				"jiraApiToken" in forges
			) {
				const clearing =
					forges.jiraBaseUrl === null || forges.jiraApiToken === null;
				cur.forges.jira = clearing
					? { configured: false, baseUrl: null, email: null, source: "none" }
					: {
							configured:
								Boolean(forges.jiraApiToken) || cur.forges.jira.configured,
							baseUrl: forges.jiraBaseUrl ?? cur.forges.jira.baseUrl,
							email: forges.jiraEmail ?? cur.forges.jira.email,
							source:
								forges.jiraApiToken || cur.forges.jira.configured
									? "file"
									: "none",
						};
			}
		}
		return c.json(cur);
	});

	app.get("/settings/control-policy", (c) => c.json({ policy: controlPolicy }));
	app.put("/settings/control-policy", async (c) => {
		requireSession(c.req.raw);
		const b = (await jsonBody(c.req.raw)) as { policy?: W.AgentControlPolicy };
		if (
			b.policy !== "confirm" &&
			b.policy !== "auto-owned" &&
			b.policy !== "deny"
		)
			throw badRequest("policy: confirm, auto-owned, or deny");
		controlPolicy = b.policy;
		return c.json({ policy: controlPolicy });
	});

	app.get("/agents/:id/scripts", (c) =>
		c.json({ scripts: mockScriptsFor(agentOr404(c.req.param("id"))) }),
	);
	app.post("/agents/:id/scripts/run", async (c) => {
		const raw = c.req.param("id");
		const a = agentOr404(raw);
		const b = await act<{ scriptId?: string }>(
			c,
			"scripts.run",
			{ agent: raw },
			{
				params: (p) => {
					if (!p.scriptId) throw badRequest("scriptId: required");
					return { scriptId: p.scriptId };
				},
			},
		);
		const script = mockScriptsFor(a).find((s) => s.id === b.scriptId);
		if (!script) throw notFound(`Unknown script ${b.scriptId}`);
		return c.json({
			ok: true,
			exitCode: 0,
			stdout: `$ ${script.command}\n✓ ${script.name} finished cleanly in 142ms\n`,
			stderr: "",
			durationMs: 142,
		} satisfies W.ScriptRunResult);
	});

	app.post("/agents/:id/fork", async (c) => {
		const raw = c.req.param("id");
		const parent = agentOr404(raw);
		const params = await act(c, "agents.fork", { agent: raw });
		const forkRef = typeof params.ref === "string" ? params.ref.trim() : "";
		if (forkRef) {
			if (params.worktree === false)
				throw badRequest(
					"Forking from a checkpoint requires an isolated worktree.",
				);
			if (
				!(mockCheckpoints.get(parent.id) ?? []).some(
					(cp) => cp.id === forkRef || cp.ref === forkRef,
				)
			)
				throw notFound(
					`Checkpoint "${forkRef}" not found for agent:${parent.name}.`,
				);
		}
		const m = machineByName.get(parent.machineId) ?? machines[0]!;
		const child = makeAgent(m, parent.project ?? "apparish", {
			name:
				(typeof params.name === "string" && params.name.trim()) ||
				`${parent.name}-fork`,
			harness:
				(typeof params.harness === "string" && params.harness) ||
				parent.harness,
			model: parent.model,
			branch:
				(typeof params.branch === "string" && params.branch) || parent.branch,
			worktree:
				params.worktree === false ? null : (parent.worktree ?? "wt-fork"),
			status: "idle",
			activity: forkRef
				? `forked from ${parent.name} (${forkRef})`
				: `forked from ${parent.name}`,
			...(forkRef
				? { rollingSummary: `Forked from ${parent.name} at ${forkRef}` }
				: {}),
			lastActive: Date.now(),
			statusSince: Date.now(),
			hasTranscript: true,
			lineage: { parentId: parent.id, parentName: parent.name, kind: "fork" },
			fixed: true,
		});
		rtAdded.add(child);
		refreshAllStreams();
		return c.json({
			ok: true,
			action: "fork",
			approvedBy: "operator",
			launchId: `l_fork_${Date.now().toString(36)}`,
			agentId: child.id,
		} satisfies W.ManageAgentResult);
	});

	for (const action of ["archive", "unarchive"] as const) {
		app.post(`/agents/:id/${action}`, async (c) => {
			const raw = c.req.param("id");
			const unarchive = action === "unarchive";
			await act(
				c,
				"agents.archive",
				{ agent: raw },
				{ allowEmpty: true, params: () => ({ unarchive }) },
			);
			const a = rtTouch(agentOr404(raw));
			a.softArchived = !unarchive;
			refreshAllStreams();
			return c.json({
				ok: true,
				action,
				approvedBy: "operator",
				agentId: a.id,
			} satisfies W.ManageAgentResult);
		});
	}

	app.get("/agents/:id/checkpoints", (c) => {
		const a = agentOr404(c.req.param("id"));
		return c.json({ agentId: a.id, items: mockCheckpoints.get(a.id) ?? [] });
	});
	app.post("/agents/:id/checkpoints", async (c) => {
		const raw = c.req.param("id");
		const a = agentOr404(raw);
		const params = await act<{
			label?: string;
			turnId?: string;
			eventId?: string;
		}>(c, "checkpoints.create", { agent: raw }, { allowEmpty: true });
		const cpId = `cp_${Date.now().toString(36)}_${++mockCpSeq}`;
		const cp = makeCheckpoint(a, cpId, 2, Date.now(), {
			commitSha: sha1(`${a.id}:${cpId}:${Math.random()}`),
			...(typeof params.turnId === "string" && params.turnId
				? { turnId: params.turnId }
				: {}),
			...(typeof params.eventId === "string" && params.eventId
				? { eventId: params.eventId }
				: {}),
			...(typeof params.label === "string" && params.label.trim()
				? { label: params.label.trim() }
				: {}),
		});
		mockCheckpoints.set(a.id, [cp, ...(mockCheckpoints.get(a.id) ?? [])]);
		return c.json({
			ok: true,
			action: "checkpoint",
			agentId: a.id,
			checkpoint: cp,
			detail: `Saved checkpoint ${cp.id}${cp.label ? ` (${cp.label})` : ""} · ${cp.filesChanged} files`,
			approvedBy: "operator",
		} satisfies W.ManageAgentResult);
	});
	app.post("/agents/:id/checkpoints/:cpId/restore", async (c) => {
		const raw = c.req.param("id");
		const cpId = c.req.param("cpId");
		const a = agentOr404(raw);
		await act(
			c,
			"checkpoints.restore",
			{ agent: raw },
			{ allowEmpty: true, params: () => ({ ref: cpId }) },
		);
		const list = mockCheckpoints.get(a.id) ?? [];
		const target = list.find((cp) => cp.id === cpId || cp.ref === cpId);
		if (!target)
			throw notFound(`Checkpoint "${cpId}" not found for agent ${a.name}.`);
		const backupId = `cp_backup_${Date.now().toString(36)}_${++mockCpSeq}`;
		const backupCheckpoint = makeCheckpoint(
			a,
			backupId,
			target.filesChanged,
			Date.now(),
			{
				repoRoot: target.repoRoot,
				label: `pre-restore backup (before ${target.id})`,
				commitSha: sha1(`backup:${a.id}:${backupId}`),
			},
		);
		mockCheckpoints.set(a.id, [backupCheckpoint, ...list]);
		return c.json({
			ok: true,
			action: "restore",
			agentId: a.id,
			checkpoint: target,
			backupCheckpoint,
			filesRestored: target.filesChanged,
			detail: `Restored ${target.filesChanged} files to ${target.id} (backup ${backupCheckpoint.id})`,
			approvedBy: "operator",
		} satisfies W.ManageAgentResult);
	});

	app.get("/agents/:id/commits", (c) => {
		const a = agentOr404(c.req.param("id"));
		return c.json({ agentId: a.id, items: mockCommits.get(a.id) ?? [] });
	});
	app.get("/git/why", (c) => {
		const sha = (c.req.query("sha") ?? "").trim();
		if (!sha) throw badRequest("Commit SHA is required.");
		const repoRoot = c.req.query("repoRoot")?.trim();
		for (const list of mockCommits.values()) {
			const hit = list.find(
				(cm) =>
					(cm.sha === sha || cm.sha.startsWith(sha) || cm.shortSha === sha) &&
					(!repoRoot || cm.repoRoot === repoRoot),
			);
			if (hit) return c.json({ attribution: hit });
		}
		return c.json({ attribution: null });
	});

	app.get("/fleet", (c) => {
		const visible = agents.filter((a) => !a.softArchived);
		return c.json({
			agents: visible.slice(0, 60).map((a) => ({
				id: a.id,
				name: a.name,
				machine: a.machine,
				...(a.project ? { project: a.project } : {}),
				...(a.branch ? { branch: a.branch } : {}),
				harness: a.harness,
				state: a.status,
				...(a.rollingSummary ? { rollingSummary: a.rollingSummary } : {}),
			})),
			machines: machines.slice(0, 20).map((m) => {
				const on = visible.filter((a) => a.machineId === m.id);
				const busyAgents = on.filter((a) => a.status === "busy").length;
				const needsYou = on.filter((a) => a.status === "needs-you").length;
				return {
					id: m.id,
					name: m.name,
					online: m.link === "local" || m.link === "tailnet",
					totalAgents: on.length,
					busyAgents,
					needsYou,
					loadRatio: on.length ? (busyAgents + needsYou) / on.length : 0,
				};
			}),
			overlaps: [],
			limits: null,
		} satisfies W.FleetStatus);
	});
}
