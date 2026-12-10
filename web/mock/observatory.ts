import { createHash } from "node:crypto";
import type {
	AgentControlPolicy,
	AgentProfile,
	CommitAttribution,
	FleetStatus,
	ForgeIssueItem,
	ForgeProvider,
	IntegrationsStatus,
	ManageAgentResult,
	RepoScript,
	ScriptRunResult,
	TurnCheckpoint,
} from "../../src/http/wire.ts";
import {
	agents,
	FIX,
	type MockAgent,
	machineByName,
	machines,
	makeAgent,
} from "./data.ts";
import {
	agentOr404,
	badRequest,
	json,
	jsonBody,
	notFound,
	rtAdded,
	rtTouch,
} from "./http.ts";
import { refresh, streams } from "./sse.ts";
import { resetMockTerminals } from "./terminals.ts";
import { logFor } from "./transcript.ts";

export const mockControlPolicyState = {
	value: "confirm" as AgentControlPolicy,
};
function defaultMockIntegrations(): IntegrationsStatus {
	return {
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
	};
}

const MOCK_FORGE_ISSUES: ForgeIssueItem[] = [
	{
		id: "github:1378",
		provider: "github",
		key: "#1378",
		number: 1378,
		title: "Token refresh races with logout",
		state: "open",
		url: "https://github.com/acme/apparish/issues/1378",
		labels: ["bug", "auth", "good first issue"],
		branchSuggestion: "fix/1378-token-refresh-races-with-logout",
		project: "acme/apparish",
		body: "When a refresh is in flight and the user logs out, the old token is written back.",
	},
	{
		id: "gitlab:42",
		provider: "gitlab",
		key: "!42",
		number: 42,
		title: "Preserve SSE cursor across reconnects",
		state: "open",
		url: "https://gitlab.com/acme/apparish/-/issues/42",
		labels: ["reliability", "sse"],
		branchSuggestion: "fix/42-preserve-sse-cursor-across-reconnects",
		project: "acme/apparish",
		body: "Reconnect resumes from last event sequence rather than re-streaming from byte 0.",
	},
	{
		id: "linear:ENG-104",
		provider: "linear",
		key: "ENG-104",
		title: "Zero-downtime passkey rotation",
		state: "open",
		url: "https://linear.app/acme/issue/ENG-104",
		labels: ["security", "passkey"],
		branchSuggestion: "feat/eng-104-zero-downtime-passkey-rotation",
		project: "ENG",
		body: "Allow enrolling a replacement passkey before removing the previous credential.",
	},
	{
		id: "jira:OPS-88",
		provider: "jira",
		key: "OPS-88",
		title: "Audit stale worktree prune metrics",
		state: "open",
		url: "https://acme.atlassian.net/browse/OPS-88",
		labels: ["ops", "worktree"],
		branchSuggestion: "chore/ops-88-audit-stale-worktree-prune-metrics",
		project: "OPS",
		body: "Emit counter when linked worktrees are cleaned up on PR merge.",
	},
];
const SEED_PROFILES: AgentProfile[] = [
	{
		id: "prof_implementer",
		name: "Implementer",
		harness: "claude",
		model: null,
		effort: "high",
		mode: null,
		worktree: true,
		copyEnv: true,
		tags: ["role:implementer"],
		promptPrefix: null,
		setupCmd: "bun install --frozen-lockfile",
		updatedAt: Date.now() - 86_400_000,
	},
	{
		id: "prof_verifier",
		name: "Adversarial Verifier",
		harness: "codex",
		model: null,
		effort: "high",
		mode: "plan",
		worktree: true,
		copyEnv: true,
		tags: ["role:verifier"],
		promptPrefix: "Review critically and verify edge cases.",
		setupCmd: null,
		updatedAt: Date.now() - 43_200_000,
	},
	{
		id: "prof_quickfix",
		name: "Quick Fix",
		harness: "claude",
		model: null,
		effort: "medium",
		mode: null,
		worktree: false,
		copyEnv: true,
		tags: ["role:fixer"],
		promptPrefix: null,
		setupCmd: null,
		updatedAt: Date.now() - 3_600_000,
	},
];
const mockProfiles = new Map<string, AgentProfile>(
	SEED_PROFILES.map((p) => [p.id, { ...p }]),
);

function mockScriptsFor(a: MockAgent): RepoScript[] {
	if (!a.project || a.project.includes("plain-folder")) return [];
	return [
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
}

const mockCheckpoints = new Map<string, TurnCheckpoint[]>();
const mockCommits = new Map<string, CommitAttribution[]>();
let mockCpSeq = 10;

export const mockIntegrationsState = { value: defaultMockIntegrations() };
export {
	defaultMockIntegrations,
	MOCK_FORGE_ISSUES,
	mockCheckpoints,
	mockCommits,
	mockProfiles,
	mockScriptsFor,
};

function pickCommitEventId(a: MockAgent): string {
	const evs = logFor(a).events;
	const hit = [...evs]
		.reverse()
		.find((e) => e.kind === "text" && e.role === "assistant");
	return hit?.id ?? `${a.id}#1`;
}

export function seedObservatory() {
	mockCheckpoints.clear();
	mockCommits.clear();
	mockCpSeq = 10;
	resetMockTerminals();
	const now = Date.now();
	const codexEvent = pickCommitEventId(FIX.codex);
	const authEvent = pickCommitEventId(FIX.auth);
	mockCheckpoints.set(FIX.codex.id, [
		{
			id: "cp_codex_2",
			agentId: FIX.codex.id,
			agentName: FIX.codex.name,
			repoRoot: "~/Projects/apparish",
			eventId: codexEvent,
			label: "After webhook idempotency guard",
			ref: `refs/pulsar/checkpoints/${FIX.codex.id.replace(/[:/]/g, "_")}/cp_codex_2`,
			commitSha: "a4c91e27b3d80f12e9a411c6b78d0e3f5512a9b0",
			treeSha: "4b825dc642cb6eb9a060e54bf8d69288fbee4904",
			filesChanged: 3,
			createdAt: now - 180_000,
		},
		{
			id: "cp_codex_1",
			agentId: FIX.codex.id,
			agentName: FIX.codex.name,
			repoRoot: "~/Projects/apparish",
			label: "Initial billing audit snapshot",
			ref: `refs/pulsar/checkpoints/${FIX.codex.id.replace(/[:/]/g, "_")}/cp_codex_1`,
			commitSha: "7e21d049c5a18b34f012e9b8a6c4d2e1f0987654",
			treeSha: "9e21d049c5a18b34f012e9b8a6c4d2e1f0987654",
			filesChanged: 1,
			createdAt: now - 600_000,
		},
	]);
	mockCheckpoints.set(FIX.auth.id, [
		{
			id: "cp_auth_1",
			agentId: FIX.auth.id,
			agentName: FIX.auth.name,
			repoRoot: "~/Projects/apparish",
			eventId: authEvent,
			label: "Before mutex refactor",
			ref: `refs/pulsar/checkpoints/${FIX.auth.id.replace(/[:/]/g, "_")}/cp_auth_1`,
			commitSha: "c81f3a90d2e41b67a09876543210fedcba987654",
			treeSha: "d81f3a90d2e41b67a09876543210fedcba987654",
			filesChanged: 2,
			createdAt: now - 320_000,
		},
	]);
	mockCommits.set(FIX.codex.id, [
		{
			sha: "a4c91e27b3d80f12e9a411c6b78d0e3f5512a9b0",
			shortSha: "a4c91e2",
			repoRoot: "~/Projects/apparish",
			agentId: FIX.codex.id,
			agentName: FIX.codex.name,
			harness: FIX.codex.harness,
			machine: FIX.codex.machine,
			branch: FIX.codex.branch ?? undefined,
			eventId: codexEvent,
			summary: "Guard billing webhook retries with idempotency key",
			recordedAt: now - 240_000,
		},
		{
			sha: "7e21d049c5a18b34f012e9b8a6c4d2e1f0987654",
			shortSha: "7e21d04",
			repoRoot: "~/Projects/apparish",
			agentId: FIX.codex.id,
			agentName: FIX.codex.name,
			harness: FIX.codex.harness,
			machine: FIX.codex.machine,
			branch: FIX.codex.branch ?? undefined,
			summary: "Add invoice replay regression test",
			recordedAt: now - 540_000,
		},
	]);
	mockCommits.set(FIX.auth.id, [
		{
			sha: "c81f3a90d2e41b67a09876543210fedcba987654",
			shortSha: "c81f3a9",
			repoRoot: "~/Projects/apparish",
			agentId: FIX.auth.id,
			agentName: FIX.auth.name,
			harness: FIX.auth.harness,
			machine: FIX.auth.machine,
			branch: FIX.auth.branch ?? undefined,
			eventId: authEvent,
			summary: "Serialize concurrent token refresh behind Mutex",
			recordedAt: now - 300_000,
		},
	]);
}

seedObservatory();

export async function handleObservatoryRoutes(ctx: {
	req: Request;
	path: string;
	seg: string[];
	q: URLSearchParams;
	GET: boolean;
	POST: boolean;
	PUT: boolean;
	PATCH: boolean;
	DELETE: boolean;
	requireSession: (req: Request) => void;
	requireActing: (
		req: Request,
		op: string,
		target: { agent?: string; machine?: string },
		params: unknown,
		assertion: unknown,
	) => Promise<void>;
}): Promise<Response | null> {
	const {
		req,
		path,
		seg,
		q,
		GET,
		POST,
		PUT,
		PATCH,
		DELETE,
		requireSession,
		requireActing,
	} = ctx;
	if (GET && path === "/profiles")
		return json({ items: [...mockProfiles.values()] });
	if (POST && path === "/profiles") {
		const b = (await jsonBody(req)) as Partial<AgentProfile>;
		const name = typeof b.name === "string" ? b.name.trim() : "";
		if (!name) throw badRequest("name: required");
		const id = b.id?.trim() || `prof_${Date.now().toString(36)}`;
		const profile: AgentProfile = {
			id,
			name,
			harness: b.harness ?? null,
			model: b.model ?? null,
			effort: b.effort ?? null,
			mode: b.mode ?? null,
			worktree: Boolean(b.worktree),
			copyEnv: b.copyEnv ?? true,
			tags: Array.isArray(b.tags) ? b.tags.map(String) : [],
			promptPrefix: b.promptPrefix ?? null,
			setupCmd: b.setupCmd ?? null,
			updatedAt: Date.now(),
		};
		mockProfiles.set(id, profile);
		return json({ profile });
	}
	if (PATCH && seg[0] === "profiles" && seg.length === 2) {
		const existing = mockProfiles.get(seg[1]!);
		if (!existing) throw notFound(`No profile ${seg[1]}`);
		const b = (await jsonBody(req)) as Partial<AgentProfile>;
		const name = typeof b.name === "string" ? b.name.trim() : existing.name;
		if (!name) throw badRequest("name: required");
		const profile: AgentProfile = {
			id: existing.id,
			name,
			harness: b.harness === undefined ? existing.harness : b.harness,
			model: b.model === undefined ? existing.model : b.model,
			effort: b.effort === undefined ? existing.effort : b.effort,
			mode: b.mode === undefined ? existing.mode : b.mode,
			worktree: b.worktree === undefined ? existing.worktree : !!b.worktree,
			copyEnv: b.copyEnv === undefined ? existing.copyEnv : !!b.copyEnv,
			tags: b.tags === undefined ? existing.tags : b.tags.map(String),
			promptPrefix:
				b.promptPrefix === undefined ? existing.promptPrefix : b.promptPrefix,
			setupCmd: b.setupCmd === undefined ? existing.setupCmd : b.setupCmd,
			updatedAt: Date.now(),
		};
		mockProfiles.set(existing.id, profile);
		return json({ profile });
	}
	if (DELETE && seg[0] === "profiles" && seg.length === 2) {
		if (!mockProfiles.delete(seg[1]!)) throw notFound("No such profile");
		return json({ ok: true });
	}
	if (GET && path === "/forges/issues") {
		const provParam = q.get("provider") ?? "all";
		const query = (q.get("query") ?? q.get("q") ?? "").trim().toLowerCase();
		const validProv: ReadonlySet<string> = new Set([
			"github",
			"gitlab",
			"linear",
			"jira",
		]);
		const provider = validProv.has(provParam)
			? (provParam as ForgeProvider)
			: null;
		const items = MOCK_FORGE_ISSUES.filter((item) => {
			if (provider && item.provider !== provider) return false;
			if (!query) return true;
			return (
				item.key.toLowerCase().includes(query) ||
				item.title.toLowerCase().includes(query) ||
				item.labels.some((l) => l.toLowerCase().includes(query))
			);
		});
		return json({ items });
	}
	if (GET && path === "/settings/integrations")
		return json(mockIntegrationsState.value);
	if (POST && path === "/settings/integrations") {
		const body = await jsonBody(req);
		if (!body || typeof body !== "object" || Array.isArray(body))
			throw badRequest("the body must be an object");
		const { assertion, ...params } = body as Record<string, unknown>;
		await requireActing(req, "settings.integrations", {}, params, assertion);
		const llm = params.llm as
			| {
					baseUrl?: string | null;
					model?: string | null;
					apiKey?: string | null;
					clear?: boolean;
			  }
			| undefined;
		if (llm) {
			if (llm.clear || llm.apiKey === null) {
				mockIntegrationsState.value = {
					...mockIntegrationsState.value,
					llm: defaultMockIntegrations().llm,
				};
			} else {
				mockIntegrationsState.value = {
					...mockIntegrationsState.value,
					llm: {
						configured:
							Boolean(llm.apiKey) || mockIntegrationsState.value.llm.configured,
						baseUrl: llm.baseUrl ?? mockIntegrationsState.value.llm.baseUrl,
						model: llm.model ?? mockIntegrationsState.value.llm.model,
						source:
							llm.apiKey || mockIntegrationsState.value.llm.configured
								? "file"
								: "none",
					},
				};
			}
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
			if ("linearApiKey" in forges) {
				mockIntegrationsState.value = {
					...mockIntegrationsState.value,
					forges: {
						...mockIntegrationsState.value.forges,
						linear: forges.linearApiKey
							? { configured: true, source: "file" }
							: { configured: false, source: "none" },
					},
				};
			}
			if (
				"jiraBaseUrl" in forges ||
				"jiraEmail" in forges ||
				"jiraApiToken" in forges
			) {
				const clearing =
					forges.jiraBaseUrl === null || forges.jiraApiToken === null;
				mockIntegrationsState.value = {
					...mockIntegrationsState.value,
					forges: {
						...mockIntegrationsState.value.forges,
						jira: clearing
							? {
									configured: false,
									baseUrl: null,
									email: null,
									source: "none",
								}
							: {
									configured:
										Boolean(forges.jiraApiToken) ||
										mockIntegrationsState.value.forges.jira.configured,
									baseUrl:
										forges.jiraBaseUrl ??
										mockIntegrationsState.value.forges.jira.baseUrl,
									email:
										forges.jiraEmail ??
										mockIntegrationsState.value.forges.jira.email,
									source:
										forges.jiraApiToken ||
										mockIntegrationsState.value.forges.jira.configured
											? "file"
											: "none",
								},
					},
				};
			}
		}
		return json(mockIntegrationsState.value);
	}
	if (GET && path === "/settings/control-policy")
		return json({ policy: mockControlPolicyState.value });
	if (PUT && path === "/settings/control-policy") {
		requireSession(req);
		const b = (await jsonBody(req)) as { policy?: AgentControlPolicy };
		if (
			b.policy !== "confirm" &&
			b.policy !== "auto-owned" &&
			b.policy !== "deny"
		)
			throw badRequest("policy: confirm, auto-owned, or deny");
		mockControlPolicyState.value = b.policy;
		return json({ policy: mockControlPolicyState.value });
	}
	if (GET && seg[0] === "agents" && seg[2] === "scripts" && seg.length === 3) {
		const a = agentOr404(seg[1]!);
		return json({ scripts: mockScriptsFor(a) });
	}
	if (
		POST &&
		seg[0] === "agents" &&
		seg[2] === "scripts" &&
		seg[3] === "run" &&
		seg.length === 4
	) {
		const raw = seg[1]!;
		const a = agentOr404(raw);
		const b = (await jsonBody(req)) as {
			scriptId?: string;
			assertion?: unknown;
		};
		if (!b.scriptId) throw badRequest("scriptId: required");
		await requireActing(
			req,
			"scripts.run",
			{ agent: raw },
			{ scriptId: b.scriptId },
			b.assertion,
		);
		const script = mockScriptsFor(a).find((s) => s.id === b.scriptId);
		if (!script) throw notFound(`Unknown script ${b.scriptId}`);
		const out: ScriptRunResult = {
			ok: true,
			exitCode: 0,
			stdout: `$ ${script.command}\n✓ ${script.name} finished cleanly in 142ms\n`,
			stderr: "",
			durationMs: 142,
		};
		return json(out);
	}
	if (POST && seg[0] === "agents" && seg[2] === "fork" && seg.length === 3) {
		const raw = seg[1]!;
		const parent = agentOr404(raw);
		const b = (await jsonBody(req)) as Record<string, unknown>;
		const { assertion, ...params } = b;
		await requireActing(req, "agents.fork", { agent: raw }, params, assertion);
		const forkRef = typeof params.ref === "string" ? params.ref.trim() : "";
		if (forkRef) {
			if (params.worktree === false)
				throw badRequest(
					"Forking from a checkpoint requires an isolated worktree.",
				);
			const foundCp = (mockCheckpoints.get(parent.id) ?? []).find(
				(c) => c.id === forkRef || c.ref === forkRef,
			);
			if (!foundCp)
				throw notFound(
					`Checkpoint "${forkRef}" not found for agent:${parent.name}.`,
				);
		}
		const m = machineByName.get(parent.machineId) ?? machines[0]!;
		const forkName =
			(typeof params.name === "string" && params.name.trim()) ||
			`${parent.name}-fork`;
		const child = makeAgent(m, parent.project ?? "apparish", {
			name: forkName,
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
			lineage: {
				parentId: parent.id,
				parentName: parent.name,
				kind: "fork",
			},
			fixed: true,
		});
		rtAdded.add(child);
		for (const st of streams.values()) if (st.push) refresh(st);
		const out: ManageAgentResult = {
			ok: true,
			action: "fork",
			approvedBy: "operator",
			launchId: `l_fork_${Date.now().toString(36)}`,
			agentId: child.id,
		};
		return json(out);
	}
	if (
		POST &&
		seg[0] === "agents" &&
		(seg[2] === "archive" || seg[2] === "unarchive") &&
		seg.length === 3
	) {
		const raw = seg[1]!;
		const unarchive = seg[2] === "unarchive";
		const b = (await jsonBody(req).catch(() => ({}))) as {
			assertion?: unknown;
		};
		await requireActing(
			req,
			"agents.archive",
			{ agent: raw },
			{ unarchive },
			b?.assertion,
		);
		const a = rtTouch(agentOr404(raw));
		a.softArchived = !unarchive;
		for (const st of streams.values()) if (st.push) refresh(st);
		const out: ManageAgentResult = {
			ok: true,
			action: unarchive ? "unarchive" : "archive",
			approvedBy: "operator",
			agentId: a.id,
		};
		return json(out);
	}
	// Observatory: Checkpoints, Commit Attribution, Git Why, Fleet Status.
	if (
		GET &&
		seg[0] === "agents" &&
		seg[2] === "checkpoints" &&
		seg.length === 3
	) {
		const a = agentOr404(seg[1]!);
		return json({
			agentId: a.id,
			items: mockCheckpoints.get(a.id) ?? [],
		});
	}
	if (
		POST &&
		seg[0] === "agents" &&
		seg[2] === "checkpoints" &&
		seg.length === 3
	) {
		const raw = seg[1]!;
		const a = agentOr404(raw);
		const b = (await jsonBody(req).catch(() => ({}))) as {
			label?: string;
			turnId?: string;
			eventId?: string;
			assertion?: unknown;
		};
		const { assertion, ...params } = b;
		await requireActing(
			req,
			"checkpoints.create",
			{ agent: raw },
			params,
			assertion,
		);
		const cpId = `cp_${Date.now().toString(36)}_${++mockCpSeq}`;
		const shaHex = createHash("sha1")
			.update(`${a.id}:${cpId}:${Math.random()}`)
			.digest("hex");
		const cp: TurnCheckpoint = {
			id: cpId,
			agentId: a.id,
			agentName: a.name,
			repoRoot: a.project ? `~/Projects/${a.project}` : "~/Projects/apparish",
			...(typeof params.turnId === "string" && params.turnId
				? { turnId: params.turnId }
				: {}),
			...(typeof params.eventId === "string" && params.eventId
				? { eventId: params.eventId }
				: {}),
			...(typeof params.label === "string" && params.label.trim()
				? { label: params.label.trim() }
				: {}),
			ref: `refs/pulsar/checkpoints/${a.id.replace(/[:/]/g, "_")}/${cpId}`,
			commitSha: shaHex,
			treeSha: createHash("sha1").update(`tree:${shaHex}`).digest("hex"),
			filesChanged: 2,
			createdAt: Date.now(),
		};
		const list = mockCheckpoints.get(a.id) ?? [];
		mockCheckpoints.set(a.id, [cp, ...list]);
		const out: ManageAgentResult = {
			ok: true,
			action: "checkpoint",
			agentId: a.id,
			checkpoint: cp,
			detail: `Saved checkpoint ${cp.id}${cp.label ? ` (${cp.label})` : ""} · ${cp.filesChanged} files`,
			approvedBy: "operator",
		};
		return json(out);
	}
	if (
		POST &&
		seg[0] === "agents" &&
		seg[2] === "checkpoints" &&
		seg[4] === "restore" &&
		seg.length === 5
	) {
		const raw = seg[1]!;
		const cpId = seg[3]!;
		const a = agentOr404(raw);
		const b = (await jsonBody(req).catch(() => ({}))) as {
			assertion?: unknown;
		};
		await requireActing(
			req,
			"checkpoints.restore",
			{ agent: raw },
			{ ref: cpId },
			b?.assertion,
		);
		const list = mockCheckpoints.get(a.id) ?? [];
		const target = list.find((c) => c.id === cpId || c.ref === cpId);
		if (!target)
			throw notFound(`Checkpoint "${cpId}" not found for agent ${a.name}.`);
		const backupId = `cp_backup_${Date.now().toString(36)}_${++mockCpSeq}`;
		const shaHex = createHash("sha1")
			.update(`backup:${a.id}:${backupId}`)
			.digest("hex");
		const backupCheckpoint: TurnCheckpoint = {
			id: backupId,
			agentId: a.id,
			agentName: a.name,
			repoRoot: target.repoRoot,
			label: `pre-restore backup (before ${target.id})`,
			ref: `refs/pulsar/checkpoints/${a.id.replace(/[:/]/g, "_")}/${backupId}`,
			commitSha: shaHex,
			treeSha: createHash("sha1").update(`tree:${shaHex}`).digest("hex"),
			filesChanged: target.filesChanged,
			createdAt: Date.now(),
		};
		mockCheckpoints.set(a.id, [backupCheckpoint, ...list]);
		const out: ManageAgentResult = {
			ok: true,
			action: "restore",
			agentId: a.id,
			checkpoint: target,
			backupCheckpoint,
			filesRestored: target.filesChanged,
			detail: `Restored ${target.filesChanged} files to ${target.id} (backup ${backupCheckpoint.id})`,
			approvedBy: "operator",
		};
		return json(out);
	}
	if (GET && seg[0] === "agents" && seg[2] === "commits" && seg.length === 3) {
		const a = agentOr404(seg[1]!);
		return json({
			agentId: a.id,
			items: mockCommits.get(a.id) ?? [],
		});
	}
	if (GET && path === "/git/why") {
		const sha = (q.get("sha") ?? "").trim();
		if (!sha) throw badRequest("Commit SHA is required.");
		const repoRoot = q.get("repoRoot")?.trim();
		let found: CommitAttribution | null = null;
		for (const list of mockCommits.values()) {
			const match = list.find(
				(c) =>
					(c.sha === sha || c.sha.startsWith(sha) || c.shortSha === sha) &&
					(!repoRoot || c.repoRoot === repoRoot),
			);
			if (match) {
				found = match;
				break;
			}
		}
		return json({ attribution: found });
	}
	if (GET && path === "/fleet") {
		const visible = agents.filter((a) => !a.softArchived);
		const fleet: FleetStatus = {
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
				const busy = on.filter((a) => a.status === "busy").length;
				const needs = on.filter((a) => a.status === "needs-you").length;
				return {
					id: m.id,
					name: m.name,
					online: m.link === "local" || m.link === "tailnet",
					totalAgents: on.length,
					busyAgents: busy,
					needsYou: needs,
					loadRatio: on.length ? (busy + needs) / on.length : 0,
				};
			}),
			overlaps: [],
			limits: null,
		};
		return json(fleet);
	}
	return null;
}
