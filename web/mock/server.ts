import { createHash } from "node:crypto";
import { existsSync, readFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { canonicalJson } from "../../src/canonical.ts";
import {
	type ClientErrorReport,
	ClientErrors,
	clientErrorNote,
} from "../../src/diagnostics/client-errors.ts";
import {
	CLIENT_ERROR_MAX_BYTES,
	parseClientError,
} from "../../src/diagnostics/client-errors-schema.ts";
import type {
	CommandRule,
	FileWriteResult,
	ForgeIssueItem,
	ForgeProvider,
	GitMergeResult,
	GitSuggestResult,
	HitlAnswer,
	HitlRequestInfo,
	IntegrationsStatus,
	LaneDetail,
	LaneSummary,
	LaneTaskInfo,
	ScheduleInfo,
	ScheduleRunInfo,
	WorkflowInfo,
	WorkflowRunInfo,
} from "../../src/http/wire.ts";
import { generateVapidKeys } from "../../src/push/webpush.ts";
import { RpcError } from "../../src/rpc.ts";
import {
	matches,
	parseSelector,
	type Selector,
	withoutKey,
} from "../../src/selector.ts";
import { actDigest } from "../../src/service/acting.ts";
import type { Principal } from "../../src/service/caller.ts";
import { fileWriteParams, looksSecret } from "../../src/service/files.ts";
import {
	answerApproves,
	answerHash,
	answerLabel,
	cleanAnswer,
	needsDetail as interactionDetail,
} from "../../src/service/interactions.ts";
import {
	type ApprovalBinding,
	MemoryPasskeyStore,
	Passkeys,
	proverLabel,
	proverMethod,
} from "../../src/service/passkeys.ts";
/**
 * Development and e2e mock of the pulsar HTTP API (`/api/v1`), plus a static
 * server for the built app in dist/web with the daemon's headers and CSP.
 *
 * Every response is typed with the daemon's wire contract (src/http/wire.ts)
 * and follows the daemon's behavior (src/transport/http.ts,
 * src/service/views.ts, src/service/app.ts, src/http/events.ts). What the
 * mock adds is a simulated pool: ~200 machines (some asleep or down), live
 * status churn, streaming transcripts and receipts that move on their own.
 *
 *   bun web/mock/server.ts            # http://127.0.0.1:47337
 *   PULSAR_MOCK_PORT=4000 bun web/mock/server.ts
 *   PULSAR_MOCK_FEATURES=approvals   # later-phase features, for UI work
 *   PULSAR_MOCK_POOL=small           # four machines, ~80 agents (README shots)
 *   PULSAR_MOCK_STREAM=0             # open sessions stop growing
 */
import { splitAddress } from "../../src/service/pool.ts";
import { type TurnSummary, turnNotice } from "../../src/service/push-copy.ts";
import { UserSessions } from "../../src/service/user-sessions.ts";
import { isAutoTag } from "../../src/tags.ts";
import { serveStatic } from "../../src/transport/static.ts";
import { validImageRefs } from "../../src/upload-images.ts";
import type {
	AgentControlPolicy,
	AgentProfile,
	AgentRow,
	AgentSort,
	AgentsPage,
	Approval,
	ApprovalDecision,
	AttentionItem,
	AttentionList,
	CommitAttribution,
	DeliveredMessage,
	DryRun,
	Facet,
	FacetKey,
	FacetsResponse,
	Feature,
	FleetStatus,
	Hello,
	InteractionAnswer,
	LimitWarning,
	ListUpdate,
	MachineCount,
	ManageAgentResult,
	Message,
	Page,
	Priority,
	Receipt,
	ReceiptRow,
	ReceiptState,
	ReceiptsPage,
	RepoScript,
	Rollup,
	RoomDetail,
	RoomKind,
	RoomMemberInfo,
	RoomMessageInfo,
	RoomRole,
	RoomSummary,
	ScriptRunResult,
	SearchResponse,
	SecurityNotice,
	SendDone,
	ServerEventName,
	ServerEvents,
	StopResult,
	Subscription,
	TerminalMode,
	TerminalOpenParams,
	TerminalSessionInfo,
	TreeGroup,
	TreeNode,
	TreeSort,
	TurnCheckpoint,
	UsagePeriod,
	UserSessionInfo,
	Wake,
} from "../src/api/types.ts";
import {
	fileProgress,
	openUpload,
	putFile,
	searchFiles,
} from "./attachments.ts";
import {
	changeFile,
	changesSummary,
	editChanges,
	resetChanges,
} from "./changes.ts";
import {
	mockCommands,
	mockModes,
	mockRun,
	mockSetMode,
	ranCommands,
} from "./controls.ts";
import {
	agentById,
	agents,
	BLOCKS,
	FIX,
	type MockAgent,
	machineByName,
	machineReason,
	machines,
	makeAgent,
	makeApproval,
	makeInteraction,
	OMP_BLOCKS,
	rng,
} from "./data.ts";
import {
	diagnosticsList,
	machineDiagnostics,
	mockDiagnostics,
} from "./diagnostics.ts";
import { mockContent, mockImage, mockTree } from "./files.ts";
import {
	GitMockError,
	gitCommit,
	gitControl,
	gitCreatePr,
	gitPrDetails,
	gitPush,
	gitStatus,
	resetGit,
} from "./git.ts";
import { CHART, SAMPLE_PDF, SCREENSHOT } from "./images.ts";
import { issueControl, issueDetails } from "./issues.ts";
import { launchRoute } from "./launch.ts";
import {
	prReview,
	prReviewAct,
	prReviewControl,
	prReviewFile,
	resetPrReview,
} from "./prreview.ts";
import {
	enqueue,
	QueueMockError,
	queueAct,
	queueList,
	queueReset,
	type SeedItem,
	stateForWake,
} from "./queue.ts";
import { searchMessages, warmSearch } from "./search.ts";
import {
	forParentBody,
	subagentById,
	subagentCounts,
	subagentList,
	subagentTranscript,
} from "./subagents.ts";
import {
	appendLine,
	appendOperatorTurn,
	findImage,
	logFor,
	page as transcriptPage,
	step as transcriptStep,
} from "./transcript.ts";
import {
	agentUsage,
	mockUsage,
	setLimitSettings,
	setPrice,
	usageLimits,
	usageReport,
} from "./usage.ts";

/** How the app names each harness ("handed to Claude Code"). */
const HARNESS_NAMES: Record<string, string> = {
	claude: "Claude Code",
	codex: "Codex",
	opencode: "OpenCode",
};

const PORT = Number(process.env.PULSAR_MOCK_PORT ?? 47337);
const STATIC = resolve(import.meta.dir, "../../dist/web");
const LIVE = process.env.PULSAR_MOCK_LIVE !== "0";
/** PULSAR_MOCK_STREAM=0: an open session does not grow (still screenshots). */
const STREAM = process.env.PULSAR_MOCK_STREAM !== "0";
/** The daemon's CSP (src/transport/http.ts). */
const CSP =
	process.env.PULSAR_MOCK_CSP ??
	"default-src 'self'; script-src 'self'; img-src 'self' data: blob:; frame-src 'self' blob:; frame-ancestors 'self'; base-uri 'none'; form-action 'none'; object-src 'none'";

/** The daemon's features (src/service/app.ts), plus any from PULSAR_MOCK_FEATURES. */
const mockRead = new Map<string, number>();
const FEATURES: Feature[] = [
	"catch-up",
	...new Set<Feature>([
		"tree",
		"facets",
		"send",
		"events",
		"transcripts",
		"receipts",
		"stop",
		"approvals",
		"push",
		"usage",
		"attachments",
		"launch",
		"git",
		"issues",
		"search",
		"search-saved",
		"prreview",
		"diagnostics",
		"rooms",
		"lanes",
		"hitl",
		"guardrails",
		...((process.env.PULSAR_MOCK_FEATURES ?? "")
			.split(",")
			.map((f) => f.trim())
			.filter(Boolean) as Feature[]),
	]),
];
const has = (f: Feature) => FEATURES.includes(f);

/**
 * Like the daemon's drivers: never offline agents, and a Claude session only
 * inside tmux (about half of them here, picked by id).
 */
function canStop(a: { id: string; harness: string; status: string }) {
	if (!has("stop") || a.status === "offline") return false;
	if (a.harness !== "claude") return true;
	let h = 0;
	for (const ch of a.id) h = (h + ch.charCodeAt(0)) % 997;
	return h % 2 === 0;
}

const LOCAL = "studio";
const LOGIN = "you@example.com";
const CONFIRM_ABOVE = 25;
const MAX_DRIFT = 0.05;
const TOKEN_MS = 10 * 60_000;
const WAKES: Wake[] = ["wakes", "inbox-only", "held", "refuses", "queued"];

const rand = rng(77);
/**
 * No random delivery failures (the e2e config sets it): which send draws the
 * 2% depends on test order and timing, so a test's own send could fail.
 */
const STEADY = process.env.PULSAR_MOCK_STEADY === "1";

class ApiError extends Error {
	constructor(
		readonly status: number,
		readonly code: string,
		message: string,
		readonly extra: Record<string, unknown> = {},
	) {
		super(message);
	}
}
const badRequest = (m: string) => new ApiError(400, "bad_request", m);
const notFound = (m: string) => new ApiError(404, "not_found", m);

// ------------------------------------------------------------------ rows

function address(a: MockAgent) {
	return `${a.machineId}/${a.id}`;
}

const conversationTitles = new Map<string, string | null>();
let mockControlPolicy: AgentControlPolicy = "confirm";
const fileEdits = new Map<string, string>();
const sha256 = (text: string) =>
	createHash("sha256").update(text, "utf8").digest("hex");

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
let mockIntegrations: IntegrationsStatus = defaultMockIntegrations();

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

interface MockTerminal {
	info: TerminalSessionInfo;
	buffer: string;
	lineBuf: string;
	lastWasCr: boolean;
	listeners: Set<(event: string, data: unknown) => void>;
}
const mockTerminals = new Map<string, MockTerminal>();
let mockTermSeq = 0;

function emitTerminal(t: MockTerminal, event: string, data: unknown) {
	for (const fn of [...t.listeners]) fn(event, data);
}

function appendTerminalChunk(t: MockTerminal, chunk: string) {
	t.buffer = (t.buffer + chunk).slice(-16384);
	emitTerminal(t, "data", { chunk });
}

function pickCommitEventId(a: MockAgent): string {
	const evs = logFor(a).events;
	const hit = [...evs]
		.reverse()
		.find((e) => e.kind === "text" && e.role === "assistant");
	return hit?.id ?? `${a.id}#1`;
}

function seedObservatory() {
	mockCheckpoints.clear();
	mockCommits.clear();
	mockCpSeq = 10;
	for (const t of mockTerminals.values()) {
		emitTerminal(t, "close", {});
	}
	mockTerminals.clear();
	mockTermSeq = 0;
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

interface MockRoom {
	slug: string;
	title: string;
	goal: string | null;
	kind: RoomKind;
	createdBy: string;
	createdByName: string;
	archived: boolean;
	createdAt: number;
	updatedAt: number;
	members: Map<string, RoomMemberInfo>;
	messages: RoomMessageInfo[];
	seq: number;
}

const mockRooms = new Map<string, MockRoom>();
let mockRoomMsgSeq = 0;

function extractMockMentions(body: string): string[] {
	const found = new Set<string>();
	for (const m of body.matchAll(/(?:^|[\s(])@([a-zA-Z0-9._:@/-]{1,64})/g)) {
		const raw = m[1]?.replace(/[.,!?;:)]+$/, "");
		if (raw) found.add(raw.toLowerCase());
	}
	return [...found];
}

function normalizeMockSlug(raw: string): string {
	const clean = raw
		.trim()
		.replace(/^room:/, "")
		.toLowerCase()
		.replace(/[^a-z0-9_-]+/g, "-")
		.replace(/^-+|-+$/g, "");
	if (!clean) throw badRequest("Invalid room slug.");
	return clean;
}

function defaultMockRoomTitle(slug: string): string {
	return slug
		.split(/[-_]+/)
		.filter(Boolean)
		.map((w) => w.slice(0, 1).toUpperCase() + w.slice(1))
		.join(" ");
}

function enrichMockMember(m: RoomMemberInfo): RoomMemberInfo {
	const a = agentById.get(m.memberId);
	if (!a) return m;
	return {
		...m,
		memberName: a.name,
		harness: a.harness,
		status: a.status,
		machine: a.machine,
		activity: a.activity,
	};
}

function summarizeMockRoom(r: MockRoom): RoomSummary {
	const members = [...r.members.values()].map(enrichMockMember);
	const pinnedCount = r.messages.filter((m) => m.pinned).length;
	const latestMessage = r.messages[r.messages.length - 1] ?? null;
	return {
		slug: r.slug,
		title: r.title,
		goal: r.goal,
		kind: r.kind,
		createdBy: r.createdBy,
		createdByName: r.createdByName,
		archived: r.archived,
		createdAt: r.createdAt,
		updatedAt: r.updatedAt,
		memberCount: members.length,
		messageCount: r.messages.length,
		pinnedCount,
		latestMessage,
		members,
	};
}

function broadcastRoom(ev: ServerEvents["room"]) {
	for (const st of streams.values()) write(st, "room", ev);
}

function resolveMockRoomAgents(spec: string): MockAgent[] {
	const trimmed = spec.trim();
	if (!trimmed) return [];
	if (trimmed.startsWith("select:")) {
		const sel = parseSelector(trimmed.slice(7));
		return agents
			.filter((a) => !a.softArchived && matches(row(a), sel))
			.slice(0, 8);
	}
	const raw = trimmed.startsWith("agent:") ? trimmed.slice(6) : trimmed;
	const byId = agentById.get(raw);
	if (byId) return [byId];
	const lower = raw.toLowerCase();
	const byName = agents.find((a) => a.name.toLowerCase() === lower);
	return byName ? [byName] : [];
}

function seedMockRooms() {
	mockRooms.clear();
	mockRoomMsgSeq = 0;
	const now = Date.now();

	const addRoom = (input: {
		slug: string;
		title: string;
		goal: string | null;
		kind: RoomKind;
		createdAt: number;
		members: { agent?: MockAgent; id: string; name: string; role: RoomRole }[];
		messages: {
			from?: MockAgent;
			fromKind: "agent" | "operator";
			body: string;
			pinned: boolean;
			at: number;
		}[];
	}) => {
		const r: MockRoom = {
			slug: input.slug,
			title: input.title,
			goal: input.goal,
			kind: input.kind,
			createdBy: "operator",
			createdByName: "you",
			archived: false,
			createdAt: input.createdAt,
			updatedAt: input.createdAt,
			members: new Map(),
			messages: [],
			seq: 0,
		};
		for (const m of input.members) {
			r.members.set(m.id, {
				roomSlug: input.slug,
				memberId: m.id,
				memberName: m.name,
				role: m.role,
				joinedAt: input.createdAt,
				lastReadSeq: 0,
				...(m.agent
					? {
							harness: m.agent.harness,
							status: m.agent.status,
							machine: m.agent.machine,
							activity: m.agent.activity,
						}
					: {}),
			});
		}
		for (const msg of input.messages) {
			r.seq += 1;
			mockRoomMsgSeq += 1;
			const rm: RoomMessageInfo = {
				id: `rm_${mockRoomMsgSeq}`,
				roomSlug: input.slug,
				seq: r.seq,
				fromId: msg.from?.id ?? "operator",
				fromName: msg.from?.name ?? "you",
				fromHarness: msg.from?.harness ?? null,
				fromKind: msg.fromKind,
				body: msg.body,
				mentions: extractMockMentions(msg.body),
				replyTo: null,
				pinned: msg.pinned,
				createdAt: msg.at,
			};
			r.messages.push(rm);
			r.updatedAt = msg.at;
		}
		mockRooms.set(r.slug, r);
	};

	addRoom({
		slug: "swarm-auth-migration",
		title: "Auth Migration Swarm",
		goal: "Coordinate JWT refresh mutex, session storage migration, and E2E coverage across auth + billing.",
		kind: "swarm",
		createdAt: now - 1_800_000,
		members: [
			{ id: "operator", name: "you", role: "operator" },
			{
				agent: FIX.auth,
				id: FIX.auth.id,
				name: FIX.auth.name,
				role: "coordinator",
			},
			{
				agent: FIX.codex,
				id: FIX.codex.id,
				name: FIX.codex.name,
				role: "verifier",
			},
			{ agent: FIX.omp, id: FIX.omp.id, name: FIX.omp.name, role: "worker" },
		],
		messages: [
			{
				fromKind: "operator",
				body: "@all Swarm kickoff: serialize token refresh behind Mutex and validate billing webhook idempotency.",
				pinned: true,
				at: now - 1_750_000,
			},
			{
				from: FIX.auth,
				fromKind: "agent",
				body: `Serialized token refresh behind Mutex; 12 unit tests passing. @${FIX.codex.name} please verify PR #1402 edge cases.`,
				pinned: false,
				at: now - 920_000,
			},
			{
				from: FIX.codex,
				fromKind: "agent",
				body: `Brief: Billing webhook idempotency holds under concurrent refresh; handing off main cleanup check to @${FIX.omp.name}.`,
				pinned: true,
				at: now - 420_000,
			},
		],
	});

	addRoom({
		slug: "committee-storage-engine",
		title: "Committee: Storage Engine",
		goal: "Compare SQLite WAL vs append-only JSONL for room persistence, replay, and crash recovery.",
		kind: "committee",
		createdAt: now - 3_600_000,
		members: [
			{ id: "operator", name: "you", role: "operator" },
			{ agent: FIX.auth, id: FIX.auth.id, name: FIX.auth.name, role: "member" },
			{
				agent: FIX.codex,
				id: FIX.codex.id,
				name: FIX.codex.name,
				role: "member",
			},
			{ agent: FIX.omp, id: FIX.omp.id, name: FIX.omp.name, role: "member" },
		],
		messages: [
			{
				fromKind: "operator",
				body: "@all Committee debate started. Topic: SQLite WAL vs append-only JSONL for bus room history. Read-only analysis only.",
				pinned: true,
				at: now - 3_500_000,
			},
			{
				from: FIX.codex,
				fromKind: "agent",
				body: "SQLite WAL provides atomic sequence numbering and indexed sinceSeq queries without scanning entire logs.",
				pinned: false,
				at: now - 2_900_000,
			},
		],
	});

	addRoom({
		slug: "ops-release",
		title: "Ops Release",
		goal: "Track release build budgets, check-dist metrics, and pre-ship smoke checks.",
		kind: "room",
		createdAt: now - 5_400_000,
		members: [
			{ id: "operator", name: "you", role: "operator" },
			{ agent: FIX.auth, id: FIX.auth.id, name: FIX.auth.name, role: "member" },
			{ agent: FIX.omp, id: FIX.omp.id, name: FIX.omp.name, role: "member" },
		],
		messages: [
			{
				from: FIX.omp,
				fromKind: "agent",
				body: "Session routing cleanup verified on main; ready for final smoke check.",
				pinned: false,
				at: now - 4_800_000,
			},
		],
	});
}
seedMockRooms();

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

const mockHitl = new Map<string, HitlRequestInfo>();
let mockGuardrails: CommandRule[] = [];

function seedMockHitlAndGuardrails() {
	mockHitl.clear();
	const now = Date.now();
	mockGuardrails = [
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

/** A mock agent as the daemon's `AgentRow`. */
function row(a: MockAgent): AgentRow {
	const needs = a.status === "needs-you";
	const pid = a.id.startsWith("pi:pid:") ? Number(a.id.slice(7)) : null;
	return {
		id: a.id,
		name: a.name,
		conversationTitle: conversationTitles.get(a.id) ?? undefined,
		...(a.controlsRevision && {
			capabilities: {
				surface: "managed-acp" as const,
				inbox: true,
				wake: true,
				stop: true,
				status: true,
				transcript: true,
				subagents: false,
				commands: true,
				controlsRevision: a.controlsRevision,
			},
		}),
		harness: a.harness,
		sessionId: pid === null ? a.id.slice(a.id.indexOf(":") + 1) : null,
		pid,
		// The gallery's logs run in /work/demo (web/mock/blocks.ts).
		cwd:
			a === BLOCKS || a === OMP_BLOCKS
				? "/work/demo"
				: a.project
					? `~/Projects/${a.project}`
					: null,
		project: a.project,
		branch: a.branch,
		...(a.repoUrl ? { repoUrl: a.repoUrl } : {}),
		machine: a.machine,
		tags: needs ? [...a.tags, "needs:you"] : a.tags,
		// The harness status under the shown state.
		status:
			a.status === "offline" ? "gone" : a.status === "busy" ? "busy" : "idle",
		model: a.model,
		activity: a.activity,
		...(a.rollingSummary ? { rollingSummary: a.rollingSummary } : {}),
		inbound: a.inbound,
		registered: true,
		reach: a.reach,
		lastSeen: a.lastActive,
		createdAt: a.lastActive - 6 * 3_600_000,
		machineId: a.machineId,
		address: address(a),
		state: a.status,
		stateSince: a.statusSince,
		needsYou: needs
			? {
					reason: a.needs ?? "asked",
					since: a.statusSince,
					detail: needsDetail(a),
				}
			: null,
		wake: a.wake,
		hasTranscript: a.hasTranscript,
		canStop: canStop(a),
		...(a.lineage ? { lineage: a.lineage } : {}),
		...(a.softArchived ? { softArchived: true } : {}),
		...(subagentCounts(a.id) ? { subagents: subagentCounts(a.id)! } : {}),
	};
}

function needsDetail(a: MockAgent): string | null {
	if (a.needs === "approval")
		return a.approval
			? interactionDetail(
					a.approval.kind ?? "permission",
					a.approval.tool,
					a.approval.prompt ?? null,
				)
			: null;
	if (a.needs === "terminal")
		return "Waiting in the terminal: permission prompt";
	return a.question ?? null;
}

/** The tree filter box: a selector, or one plain word meaning `~word`. */
function filterSelector(filter: string | null | undefined): string {
	const f = filter?.trim() ?? "";
	if (!f) return "*";
	return /[=~#*\s,]/.test(f) ? f : `~${f}`;
}

function matching(
	selector: string | Selector | null | undefined,
	includeArchived = false,
) {
	const sel =
		typeof selector === "object" && selector
			? selector
			: parseSelector((selector as string | null | undefined) ?? "*");
	if (sel.kind === "all")
		return includeArchived ? agents : agents.filter((a) => !a.softArchived);
	return agents.filter(
		(a) => (includeArchived || !a.softArchived) && matches(row(a), sel),
	);
}

function emptyRollup(): Rollup {
	return {
		agents: 0,
		needsYou: 0,
		busy: 0,
		idle: 0,
		offline: 0,
		lastActive: null,
	};
}

function rollup(list: MockAgent[]): Rollup {
	const r = emptyRollup();
	for (const a of list) {
		r.agents++;
		if (a.status === "needs-you") r.needsYou++;
		else if (a.status === "busy") r.busy++;
		else if (a.status === "offline") r.offline++;
		else if (a.status === "unknown") r.unknown = (r.unknown ?? 0) + 1;
		else r.idle++;
		r.lastActive = Math.max(r.lastActive ?? 0, a.lastActive);
	}
	return r;
}

const STATE_RANK = { "needs-you": 0, busy: 1, idle: 2, unknown: 3, offline: 4 };
function sortAgents(list: MockAgent[], sort: AgentSort = "attention") {
	const byName = (a: MockAgent, b: MockAgent) =>
		a.name.localeCompare(b.name) || address(a).localeCompare(address(b));
	return [...list].sort((a, b) => {
		switch (sort) {
			case "name":
				return byName(a, b);
			case "recent":
				return b.lastActive - a.lastActive || byName(a, b);
			case "busy":
				return (
					Number(b.status === "busy") - Number(a.status === "busy") ||
					byName(a, b)
				);
			case "attention":
				return (
					STATE_RANK[a.status] - STATE_RANK[b.status] ||
					b.lastActive - a.lastActive ||
					byName(a, b)
				);
		}
	});
}

function wakeTotals(list: { wake: Wake }[]): Record<Wake, number> {
	const t = Object.fromEntries(WAKES.map((w) => [w, 0])) as Record<
		Wake,
		number
	>;
	for (const a of list) t[a.wake]++;
	return t;
}

// ------------------------------------------------------------------ paging

function encodeCursor(offset: number) {
	return Buffer.from(`o${offset}`).toString("base64url");
}

function decodeCursor(cursor: string | null | undefined): number {
	if (!cursor) return 0;
	const n = /^o(\d{1,9})$/.exec(
		Buffer.from(cursor, "base64url").toString(),
	)?.[1];
	if (n === undefined) throw badRequest("bad cursor");
	return Number(n);
}

function page<T>(all: T[], cursor: string | null, limit: number): Page<T> {
	const offset = decodeCursor(cursor);
	const items = all.slice(offset, offset + limit);
	const next = offset + items.length;
	return {
		items,
		total: all.length,
		nextCursor: next < all.length ? encodeCursor(next) : null,
	};
}

function intParam(
	q: URLSearchParams,
	name: string,
	dflt: number,
	max: number,
): number {
	const raw = q.get(name);
	if (raw === null || raw === "") return dflt;
	const n = Number(raw);
	if (!Number.isInteger(n) || n < 1 || n > max)
		throw badRequest(`${name}: expected an integer from 1 to ${max}`);
	return n;
}

function enumParam<T extends string>(
	q: URLSearchParams,
	name: string,
	values: readonly T[],
): T | undefined {
	const v = q.get(name);
	if (v === null || v === "") return undefined;
	if (!values.includes(v as T))
		throw badRequest(`${name}: expected one of ${values.join(", ")}`);
	return v as T;
}

const TREE_SORTS = ["needs", "busy", "recent", "name"] as const;
const AGENT_SORTS = ["attention", "recent", "name", "busy"] as const;
const AGENT_SORT: Record<TreeSort, AgentSort> = {
	needs: "attention",
	busy: "busy",
	recent: "recent",
	name: "name",
};

// ------------------------------------------------------------------ tree

const enc = encodeURIComponent;
const machineNodeId = (machineId: string) => `m:${enc(machineId)}`;
const projectNodeId = (project: string | null) => `p:${enc(project ?? "")}`;
const agentNodeId = (a: MockAgent) => `a:${enc(address(a))}`;

function parseNodeId(id: string): { machineId?: string; project?: string } {
	const out: { machineId?: string; project?: string } = {};
	for (const part of id.split("/")) {
		const m = /^([mp]):(.*)$/.exec(part);
		if (!m) throw badRequest(`bad node id ${id}`);
		let value: string;
		try {
			value = decodeURIComponent(m[2]!);
		} catch {
			throw badRequest(`bad node id ${id}`);
		}
		if (m[1] === "m") out.machineId = value;
		else out.project = value;
	}
	return out;
}

function term(key: string, value: string) {
	return `${key}=${value.replace(/[\s,]+/g, "*")}`;
}

function idTerm(list: MockAgent[]) {
	return list.length ? `id=${list.map((a) => a.id).join("|")}` : "id=";
}

function machineNode(machineId: string, list: MockAgent[]): TreeNode {
	const m = machineByName.get(machineId)!;
	const reason = machineReason(m);
	return {
		id: machineNodeId(machineId),
		kind: "machine",
		label: m.name,
		selector: term("machine", m.name),
		machineId,
		machine: m.name,
		project: null,
		link: m.link,
		...(reason ? { reason } : {}),
		rollup: rollup(list),
		childCount: new Set(list.map((a) => a.project)).size,
		agent: null,
	};
}

function projectNode(
	id: string,
	project: string | null,
	list: MockAgent[],
	within: string | null,
): TreeNode {
	const selector =
		project === null
			? idTerm(list)
			: [within ? term("machine", within) : null, term("project", project)]
					.filter(Boolean)
					.join(" ");
	const node: TreeNode = {
		id,
		kind: "project",
		label: project ?? "(no project)",
		selector,
		machineId: within,
		machine: within,
		project,
		link: null,
		rollup: rollup(list),
		childCount: within
			? list.length
			: new Set(list.map((a) => a.machineId)).size,
		agent: null,
	};
	if (within)
		node.elsewhere = new Set(
			agents
				.filter((a) => a.project === project && a.machineId !== within)
				.map((a) => a.machineId),
		).size;
	return node;
}

function agentNode(a: MockAgent): TreeNode {
	return {
		id: agentNodeId(a),
		kind: "agent",
		label: a.name,
		selector: term("id", a.id),
		machineId: a.machineId,
		machine: a.machine,
		project: a.project,
		link: null,
		rollup: null,
		childCount: 0,
		agent: row(a),
	};
}

function groupBy<T, K>(xs: T[], key: (x: T) => K) {
	const m = new Map<K, T[]>();
	for (const x of xs) {
		const k = key(x);
		const l = m.get(k);
		if (l) l.push(x);
		else m.set(k, [x]);
	}
	return m;
}

function sortNodes(
	nodes: TreeNode[],
	sort: TreeSort = "name",
	first: (a: TreeNode, b: TreeNode) => number = () => 0,
) {
	const r = (n: TreeNode) => n.rollup ?? emptyRollup();
	// Simulated federation: machines whose agents are all offline sort last.
	const away = (n: TreeNode) =>
		n.kind === "machine" && r(n).agents > 0 && r(n).offline === r(n).agents
			? 1
			: 0;
	const by: Record<TreeSort, (a: TreeNode, b: TreeNode) => number> = {
		needs: (a, b) => r(b).needsYou - r(a).needsYou || r(b).busy - r(a).busy,
		busy: (a, b) => r(b).busy - r(a).busy,
		recent: (a, b) => (r(b).lastActive ?? 0) - (r(a).lastActive ?? 0),
		name: () => 0,
	};
	return nodes.sort(
		(a, b) =>
			first(a, b) ||
			away(a) - away(b) ||
			by[sort](a, b) ||
			a.label.localeCompare(b.label),
	);
}

const localFirst = (a: TreeNode, b: TreeNode) =>
	Number(b.machineId === LOCAL) - Number(a.machineId === LOCAL);
const noProjectLast = (a: TreeNode, b: TreeNode) =>
	Number(a.project === null) - Number(b.project === null);

function treeNodes(
	group: TreeGroup,
	filter?: string | null,
	sort?: TreeSort,
): TreeNode[] {
	const list = matching(filterSelector(filter)).filter((a) => !a.softArchived);
	if (group === "projects")
		return sortNodes(
			[...groupBy(list, (a) => a.project)].map(([p, l]) =>
				projectNode(projectNodeId(p), p, l, null),
			),
			sort,
			noProjectLast,
		);
	const byMachine = groupBy(list, (a) => a.machineId);
	const nodes = [...byMachine].map(([m, l]) => machineNode(m, l));
	// Simulated federation: a known machine with no agents still shows.
	if (!filter?.trim())
		for (const m of machines)
			if (!byMachine.has(m.id)) nodes.push(machineNode(m.id, []));
	return sortNodes(nodes, sort, localFirst);
}

function childNodes(
	nodeId: string,
	filter?: string | null,
	sort?: TreeSort,
): TreeNode[] {
	const { machineId, project } = parseNodeId(nodeId);
	const list = matching(filterSelector(filter)).filter(
		(a) =>
			!a.softArchived &&
			(machineId === undefined || a.machineId === machineId) &&
			(project === undefined || (a.project ?? "") === project),
	);
	if (machineId !== undefined && project !== undefined)
		return sortAgents(list, AGENT_SORT[sort ?? "needs"]).map(agentNode);
	if (machineId !== undefined)
		return sortNodes(
			[...groupBy(list, (a) => a.project)].map(([p, l]) =>
				projectNode(
					`${machineNodeId(machineId)}/${projectNodeId(p)}`,
					p,
					l,
					machineId,
				),
			),
			sort,
			noProjectLast,
		);
	return sortNodes(
		[...groupBy(list, (a) => a.machineId)].map(([mid, l]) => {
			const node = machineNode(mid, l);
			return {
				...node,
				id: `${projectNodeId(project ?? null)}/${machineNodeId(mid)}`,
				selector: project
					? `${node.selector} ${term("project", project)}`
					: idTerm(l),
				project: project || null,
				childCount: l.length,
			};
		}),
		sort,
	);
}

// ------------------------------------------------------------------ views

function hello(): Hello {
	return {
		version: "2.0.0-mock",
		machineId: LOCAL,
		machine: LOCAL,
		fedProtocol: [1, 1],
		features: FEATURES,
		you: { login: LOGIN, node: "localhost" },
		appUrl: "https://studio.tail1234.ts.net:7337/",
		workers: machines
			.filter((m) => m.link === "tailnet" || m.link === "local")
			.map((m) => m.name),
		machines: machines.length,
		agents: agents.filter((a) => a.status !== "offline").length,
		firstRun: false,
	};
}

/** Who waits on the user: approvals first, newest first (like the daemon). */
function attention(): AttentionList {
	const items: AttentionItem[] = agents
		.filter((a) => a.status === "needs-you" && !a.softArchived)
		.sort(
			(a, b) =>
				Number(b.needs === "approval") - Number(a.needs === "approval") ||
				b.statusSince - a.statusSince,
		)
		.map((a) => {
			const r = row(a);
			const needs = r.needsYou!;
			const summary =
				a.attentionSummaryId && agentById.get(a.attentionSummaryId);
			return {
				id: `${r.address}@${needs.since}`,
				kind: needs.reason,
				agent: summary ? row(summary) : r,
				title:
					needs.detail ??
					(needs.reason === "approval" ? "Approval" : "Asked you"),
				createdAt: needs.since,
				...(has("approvals") && a.approval ? { approval: a.approval } : {}),
				...(a.needs === "terminal"
					? {
							terminal: a.expiredApproval
								? { why: "expired" as const, approval: a.expiredApproval }
								: { why: "not-sent" as const },
						}
					: {}),
			};
		});
	const covered = new Set(items.map((i) => i.agent.id));
	for (const h of mockHitl.values()) {
		if (h.status !== "pending") continue;
		const a = agentById.get(h.agentId);
		if (!a || a.status === "offline" || a.softArchived) continue;
		const existing = items.find((i) => i.agent.id === a.id);
		if (existing && !existing.approval) {
			existing.hitl = h;
			existing.title = h.title ?? existing.title;
		} else if (!covered.has(a.id)) {
			const r = row(a);
			items.push({
				id: `${r.address}@${h.createdAt}`,
				kind: "asked",
				agent: r,
				title: h.title ?? "Asked you",
				createdAt: h.createdAt,
				hitl: h,
			});
			covered.add(a.id);
		}
	}
	items.sort(
		(a, b) =>
			Number(b.kind === "approval") - Number(a.kind === "approval") ||
			b.createdAt - a.createdAt,
	);
	return { items, total: items.length };
}

const FACET_KEYS: FacetKey[] = [
	"machine",
	"project",
	"harness",
	"model",
	"branch",
	"status",
	"pr",
	"role",
	"tag",
];

function facetValues(r: AgentRow, key: FacetKey): string[] {
	switch (key) {
		case "machine":
			return r.machine ? [r.machine] : [];
		case "project":
		case "harness":
		case "model":
		case "branch":
		case "status": {
			const v = r[key];
			return v ? [v] : [];
		}
		case "pr":
		case "role":
			return r.tags
				.filter((t) => t.startsWith(`${key}:`))
				.map((t) => t.slice(key.length + 1));
		case "tag":
			return r.tags.filter(
				(t) =>
					!isAutoTag(t) &&
					!t.startsWith("pr:") &&
					!t.startsWith("role:") &&
					!t.startsWith("needs:"),
			);
	}
}

function facetTerm(key: FacetKey, value: string) {
	if (key !== "tag") return `${key}=${value}`;
	const colon = value.indexOf(":");
	return colon > 0
		? `${value.slice(0, colon)}=${value.slice(colon + 1)}`
		: value;
}

function facets(
	selectorText: string | null,
	facet: FacetKey | undefined,
	needleRaw: string | null,
	top: number,
): FacetsResponse {
	const selector = parseSelector(selectorText ?? "*");
	const total = matching(selector).length;
	const needle = needleRaw?.toLowerCase() ?? "";
	const one = (key: FacetKey): Facet => {
		const counts = new Map<string, number>();
		for (const a of matching(withoutKey(selector, key)))
			for (const v of new Set(facetValues(row(a), key)))
				if (!needle || v.toLowerCase().includes(needle))
					counts.set(v, (counts.get(v) ?? 0) + 1);
		const sorted = [...counts].sort(
			(a, b) => b[1] - a[1] || a[0].localeCompare(b[0]),
		);
		return {
			values: sorted.slice(0, top).map(([value, count]) => ({
				value,
				count,
				term: facetTerm(key, value),
			})),
			more: Math.max(0, sorted.length - top),
		};
	};
	if (facet) return { total, facet, ...one(facet) };
	return {
		total,
		facets: Object.fromEntries(FACET_KEYS.map((k) => [k, one(k)])) as Record<
			FacetKey,
			Facet
		>,
	};
}

function search(text: string, max = 5): SearchResponse {
	const needle = text.trim().toLowerCase();
	if (!needle) return { machines: [], projects: [], agents: [], tags: [] };
	const hit = (v: string | null | undefined) =>
		Boolean(v?.toLowerCase().includes(needle));
	const byMachine = groupBy(agents, (a) => a.machineId);
	return {
		machines: [...byMachine]
			.filter(([id]) => hit(id))
			.map(([id, l]) => ({
				id: machineNodeId(id),
				machineId: id,
				name: id,
				agents: l.length,
			}))
			.sort((a, b) => a.name.localeCompare(b.name))
			.slice(0, max),
		projects: [...groupBy(agents, (a) => a.project)]
			.filter(([p]) => hit(p))
			.map(([p, l]) => ({
				id: projectNodeId(p),
				name: p ?? "",
				agents: l.length,
				machines: new Set(l.map((a) => a.machineId)).size,
			}))
			.sort((a, b) => b.agents - a.agents || a.name.localeCompare(b.name))
			.slice(0, max),
		agents: sortAgents(
			agents.filter(
				(a) =>
					hit(a.name) ||
					hit(a.id) ||
					hit(a.branch) ||
					hit(a.activity) ||
					hit(a.model),
			),
		)
			.slice(0, max)
			.map(row),
		tags: [
			...agents
				.flatMap((a) => a.tags.filter(hit))
				.reduce(
					(m, t) => m.set(t, (m.get(t) ?? 0) + 1),
					new Map<string, number>(),
				),
		]
			.sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]))
			.slice(0, max)
			.map(([tag, count]) => ({ tag, count, term: facetTerm("tag", tag) })),
	};
}

// ------------------------------------------------------------------ sends

type Step = {
	at: number;
	state: ReceiptState;
	detail: string | null;
	reply?: string;
};

interface Sent {
	message: Message;
	receipts: Map<string, ReceiptRow>;
	replies: DeliveredMessage[];
	plan: Map<string, Step[]>;
}
const sent = new Map<string, Sent>();
const tokens = new Map<
	string,
	{ key: string; ids: Set<string>; expiresAt: number }
>();

function wakeOf(a: MockAgent, priority: Priority): Wake {
	if (a.wake === "wakes" && priority === "fyi") return "inbox-only";
	return a.wake;
}

const REPLIES = [
	"on it",
	"ack — pausing refresh() changes",
	"done, pushed to my branch",
	"no conflicts here",
	"will do after the current test run",
];

interface SendInput {
	imageRefs?: string[];
	to?: string;
	ids?: string[];
	body?: string;
	priority: Priority;
	expectReply: boolean;
	dryRun: boolean;
	resolveToken?: string;
	viaParent?: boolean;
	clientId?: string;
	/** Not on the wire: the send came with a passkey session (the echo's framing). */
	proven?: boolean;
}

const SEND_KEYS = new Set([
	"imageRefs",
	"to",
	"ids",
	"body",
	"priority",
	"expectReply",
	"dryRun",
	"resolveToken",
	"viaParent",
	"clientId",
]);

function parseSend(raw: unknown): SendInput {
	if (!raw || typeof raw !== "object" || Array.isArray(raw))
		throw badRequest("the body must be a JSON object");
	const o = raw as Record<string, unknown>;
	for (const k of Object.keys(o))
		if (!SEND_KEYS.has(k)) throw badRequest(`request: unrecognized key "${k}"`);
	const str = (k: string) => {
		if (o[k] !== undefined && typeof o[k] !== "string")
			throw badRequest(`${k}: expected a string`);
		return o[k] as string | undefined;
	};
	const bool = (k: string) => {
		if (o[k] !== undefined && typeof o[k] !== "boolean")
			throw badRequest(`${k}: expected a boolean`);
		return Boolean(o[k]);
	};
	const priority = (o.priority ?? "normal") as Priority;
	if (!["urgent", "normal", "fyi"].includes(priority))
		throw badRequest("priority: expected urgent, normal or fyi");
	if (
		o.ids !== undefined &&
		!(Array.isArray(o.ids) && o.ids.every((x) => typeof x === "string"))
	)
		throw badRequest("ids: expected an array of strings");
	if (o.imageRefs !== undefined && !validImageRefs(o.imageRefs))
		throw badRequest("invalid uploaded images");
	return {
		to: str("to"),
		ids: o.ids as string[] | undefined,
		imageRefs: o.imageRefs,
		body: str("body"),
		priority,
		expectReply: bool("expectReply"),
		dryRun: bool("dryRun"),
		resolveToken: str("resolveToken"),
		viaParent: bool("viaParent"),
		clientId: str("clientId"),
	};
}

/**
 * A send naming a subagent, as the daemon does it: one that takes messages
 * directly is a target of its own; one that can't is refused (409) unless
 * `viaParent`, which sends to its parent naming it.
 */
function subagentSend(input: SendInput): SendInput {
	const subId = input.ids?.find((id) => id.includes("/sub:"));
	if (!subId) return input;
	const sub = subagentById(subId);
	if (!sub) throw notFound(`no subagent ${subId}`);
	if (sub.messaging.mode === "direct") return input;
	if (!input.viaParent || input.ids!.length !== 1)
		throw new ApiError(409, "subagent_unreachable", sub.messaging.note, {
			parentId: sub.parentId,
			note: sub.messaging.note,
		});
	return {
		...input,
		ids: [sub.parentId],
		body: forParentBody(sub, input.body ?? ""),
	};
}

/** A direct subagent as a send target (its parent's record, renamed). */
function subagentTarget(id: string): MockAgent | undefined {
	const sub = subagentById(id);
	const parent = sub && agentById.get(sub.parentId);
	if (!sub || !parent || sub.messaging.mode !== "direct") return undefined;
	return { ...parent, id: sub.id, name: sub.name, status: "busy" };
}

function dryRun(key: string, targets: MockAgent[], priority: Priority): DryRun {
	const rows = targets.map((a) => ({ ...row(a), wake: wakeOf(a, priority) }));
	const byMachine = new Map<string, MachineCount>();
	for (const r of rows) {
		const m = byMachine.get(r.machineId);
		if (m) m.count++;
		else
			byMachine.set(r.machineId, {
				machineId: r.machineId,
				machine: r.machine ?? r.machineId,
				count: 1,
			});
	}
	const resolveToken = `rt_${Math.floor(rand() * 1e12).toString(36)}`;
	const expiresAt = Date.now() + TOKEN_MS;
	tokens.set(resolveToken, {
		key,
		ids: new Set(targets.map((a) => a.id)),
		expiresAt,
	});
	return {
		dryRun: true,
		count: rows.length,
		machines: byMachine.size,
		breakdown: [...byMachine.values()].sort((a, b) => b.count - a.count),
		totals: wakeTotals(rows),
		resolveToken,
		expiresAt,
		preview: rows.slice(0, 20),
	};
}

function doSend(input: SendInput): DryRun | SendDone {
	if (input.clientId && !input.dryRun) {
		const held = sentByClientId.get(input.clientId);
		if (held) return held;
		const r = doSendOnce(input) as SendDone;
		sentByClientId.set(input.clientId, r);
		return r;
	}
	return doSendOnce(input);
}

function doSendOnce(input: SendInput): DryRun | SendDone {
	const ids = input.ids?.length ? [...new Set(input.ids)] : null;
	const to = input.to?.trim() ?? "";
	if (!ids && !to) throw badRequest("give `to` (a selector) or `ids`");
	if (ids && to) throw badRequest("give `to` or `ids`, not both");
	const key = ids ? `ids:${[...ids].sort().join(",")}` : `to:${to}`;
	const targets = sortAgents(
		ids
			? ids
					.map((id) => agentById.get(id) ?? subagentTarget(id))
					.filter((a): a is MockAgent => !!a && a.status !== "offline")
			: matching(to),
	);
	const priority = input.priority;
	if (input.dryRun) return dryRun(key, targets, priority);
	if (targets.length === 0)
		throw new ApiError(
			404,
			"no_recipients",
			ids ? "none of those agents is live" : `no live agent matches "${to}"`,
		);
	const conflict = (code: string, message: string) =>
		new ApiError(409, code, message, { ...dryRun(key, targets, priority) });
	if (input.resolveToken) {
		const token = tokens.get(input.resolveToken);
		tokens.delete(input.resolveToken);
		if (!token || token.expiresAt <= Date.now() || token.key !== key)
			throw conflict(
				"stale_token",
				"the resolve token expired or belongs to another send; confirm again",
			);
		const now = new Set(targets.map((a) => a.id));
		let diff = 0;
		for (const id of now) if (!token.ids.has(id)) diff++;
		for (const id of token.ids) if (!now.has(id)) diff++;
		if (diff / Math.max(token.ids.size, 1) > MAX_DRIFT)
			throw conflict(
				"drift",
				`the recipients changed since the dry run (${token.ids.size} → ${targets.length}); confirm again`,
			);
	} else if (targets.length > CONFIRM_ABOVE) {
		throw conflict(
			"confirm",
			`a send to ${targets.length} agents needs a dry run first; confirm with its resolveToken`,
		);
	}

	const now = Date.now();
	const id = `m_${now.toString(36)}${Math.floor(rand() * 0xffffffff).toString(16)}`;
	const message: Message = {
		id,
		threadId: id,
		fromId: `user:${LOGIN}`,
		fromName: "user",
		to: ids
			? ids.length <= 10
				? `id=${ids.join("|")}`
				: `ids:${ids.length}`
			: to,
		body: input.body ?? "",
		...(input.imageRefs?.length ? { imageRefs: input.imageRefs } : {}),
		priority,
		replyTo: null,
		expectReply: input.expectReply,
		createdAt: now,
	};
	const s: Sent = {
		message,
		receipts: new Map(),
		replies: [],
		plan: new Map(),
	};
	for (const a of targets) {
		const w = wakeOf(a, priority);
		const offline = w === "queued";
		s.receipts.set(a.id, {
			messageId: id,
			agentId: a.id,
			agentName: a.name,
			state: "queued",
			via: null,
			detail: offline ? `waiting, ${a.machine} is offline` : null,
			updatedAt: now,
			machineId: a.machineId,
			machine: a.machine,
			harness: a.harness,
		});
		const steps: Step[] = [];
		if (!offline) {
			const t0 = now + 200 + rand() * 1500;
			if (w === "held")
				steps.push({
					at: t0,
					state: "held",
					detail: "held by the agent's inbound policy",
				});
			else if (w === "refuses")
				steps.push({
					at: t0,
					state: "refused",
					detail: "the agent refuses messages",
				});
			else if (rand() < 0.02 && !STEADY)
				steps.push({
					at: t0,
					state: "failed",
					detail: "harness socket closed",
				});
			else {
				steps.push({
					at: t0,
					state: "sent",
					detail: `handed to ${HARNESS_NAMES[a.harness] ?? a.harness}`,
				});
				if (w === "wakes")
					steps.push({
						at: t0 + 400 + rand() * 1500,
						state: "delivered",
						detail: "in its conversation",
					});
				steps.push({
					at: t0 + 1500 + rand() * 3000,
					state: "read",
					detail: null,
				});
				if (input.expectReply && rand() < 0.45)
					steps.push({
						at: t0 + 3000 + rand() * 8000,
						state: "replied",
						detail: null,
						reply: REPLIES[Math.floor(rand() * REPLIES.length)],
					});
			}
		}
		s.plan.set(a.id, steps);
	}
	sent.set(id, s);
	// One live recipient: its transcript records the push as the operator's
	// turn (like the daemon's frame), so the bubble shows its delivery state.
	const only = targets.length === 1 ? targets[0]! : null;
	// An agent that won't take it now: it waits in the queue strip.
	const waits = only ? stateForWake(only.wake, priority) : null;
	if (only && waits)
		enqueue(only.id, {
			messageId: id,
			body: message.body,
			state: waits,
			priority,
		});
	// Like the daemon's frame: proven, the operator's own turn; unproven, the
	// app's (a peer line). After `echoMs` (faults), so the echo can come late.
	if (only && wakeOf(only, priority) !== "queued") {
		const proven = input.proven === true;
		const echo = () => {
			const e = proven
				? appendOperatorTurn(only, message.body, id)
				: appendLine(only, message.body, "peer", {
						from: "Pulsar app",
						pulsar: { sender: "app", messageId: id, machine: "studio" },
					});
			for (const st of streams.values())
				if (st.push && st.sub.session === only.id)
					write(st, "transcript", { agent: only.id, events: [e] });
		};
		if (faults.echoHold) {
			// Held until the test releases it: lands after the response, always.
			const h = holdFor(faults.echoHold);
			h.waiting++;
			void h.gate.then(() => {
				h.waiting--;
				echo();
			});
		} else setTimeout(echo, faults.echoMs);
	}
	const receipts = [...s.receipts.values()];
	return {
		dryRun: false,
		message,
		count: receipts.length,
		totals: { queued: receipts.length },
		receipts: receipts.slice(0, 50).map((r) => ({ ...r })),
	};
}

const RECEIPT_ORDER: Record<ReceiptState, number> = {
	failed: 0,
	replied: 1,
	refused: 2,
	held: 3,
	queued: 4,
	sent: 5,
	delivered: 6,
	read: 7,
	acked: 8,
	done: 9,
	nacked: 10,
	unknown: 14,
	expired: 11,
	withdrawn: 13,
	dead: 12,
};

function receiptsOf(
	s: Sent,
	q: { state?: ReceiptState; cursor?: string | null; limit?: number } = {},
): ReceiptsPage {
	const all = [...s.receipts.values()];
	const totals: ReceiptsPage["totals"] = {};
	for (const r of all) totals[r.state] = (totals[r.state] ?? 0) + 1;
	const items = all
		.filter((r) => !q.state || r.state === q.state)
		.sort(
			(a, b) =>
				RECEIPT_ORDER[a.state] - RECEIPT_ORDER[b.state] ||
				a.agentName.localeCompare(b.agentName),
		)
		.map((r) => ({ ...r }));
	const p = page(items, q.cursor ?? null, q.limit ?? 100);
	return {
		message: s.message,
		totals,
		items: p.items,
		total: p.total,
		replies: s.replies,
		nextCursor: p.nextCursor,
	};
}

function advanceReceipts(now: number) {
	for (const s of sent.values()) {
		for (const [agentId, steps] of s.plan) {
			while (steps.length && steps[0]!.at <= now) {
				const st = steps.shift()!;
				const r = s.receipts.get(agentId)!;
				r.state = st.state;
				r.detail = st.detail;
				r.via = st.state === "sent" ? "socket" : r.via;
				r.updatedAt = now;
				if (st.reply) {
					r.reply = st.reply;
					const a = agentById.get(agentId)!;
					const replyId = `m_${now.toString(36)}${Math.floor(rand() * 0xffff).toString(16)}`;
					s.replies.push({
						id: replyId,
						threadId: s.message.threadId,
						fromId: a.id,
						fromName: a.name,
						to: "user",
						body: st.reply,
						priority: "normal",
						replyTo: s.message.id,
						expectReply: false,
						createdAt: now,
						from: {
							id: a.id,
							name: a.name,
							harness: a.harness,
							project: a.project,
						},
					});
				}
			}
		}
	}
}

// ------------------------------------------------------------------ SSE

// A new one when the mock "restarts" (`POST /__mock/restart`).
let BOOT_ID = `b${Date.now().toString(36)}`;
const RETAIN_MS = 5 * 60_000;

type TopicKind =
	| "attention"
	| "tree"
	| "children"
	| "agent"
	| "query"
	| "results"
	| "receipts"
	| "transcript"
	| "queue";

interface Computed {
	event: ServerEventName;
	full: Record<string, unknown>;
	state: Map<string, string>;
	diff: (prev: Map<string, string>) => Record<string, unknown> | null;
}

interface Stream {
	id: string;
	sub: Subscription;
	/** Last sent comparison state per topic key. */
	topics: Map<string, Map<string, string> | null>;
	push: ((chunk: string) => void) | null;
	detachedAt: number;
	/** Ends the open response (mock only: a dropped connection). */
	close?: () => void;
}
const streams = new Map<string, Stream>();
let seq = 0;

const EMPTY_SUB: Subscription = {
	expanded: [],
	window: null,
	session: null,
	query: null,
	results: null,
	receipts: [],
};

function topicKey(kind: TopicKind, ...args: string[]) {
	return JSON.stringify([kind, ...args]);
}

function topicsOf(sub: Subscription): string[] {
	const keys = [topicKey("attention")];
	const filter = sub.window?.filter ?? "";
	if (sub.window) keys.push(topicKey("tree", sub.window.group, filter));
	for (const id of sub.expanded) keys.push(topicKey("children", id, filter));
	if (sub.session)
		keys.push(
			topicKey("agent", sub.session),
			topicKey("transcript", sub.session),
		);
	if (sub.query !== null) keys.push(topicKey("query", sub.query));
	if (sub.results) {
		const r = sub.results;
		keys.push(
			topicKey(
				"results",
				r.selector,
				r.sort ?? "attention",
				String(r.offset ?? 0),
				String(r.limit ?? 50),
			),
		);
	}
	for (const id of sub.receipts) keys.push(topicKey("receipts", id));
	for (const id of sub.queue ?? []) keys.push(topicKey("queue", id));
	return keys;
}

/** JSON with `lastSeen`/`lastActive` cut to the minute (the daemon's rule). */
function compareKey(value: unknown): string {
	return JSON.stringify(value, (k, v) =>
		(k === "lastSeen" || k === "lastActive") && typeof v === "number"
			? Math.floor(v / 60_000)
			: v,
	);
}

/** `Omit` that keeps union members apart. */
type WithoutFull<T> = T extends unknown ? Omit<T, "full"> : never;

function whole<K extends ServerEventName>(
	event: K,
	payload: WithoutFull<ServerEvents[K]>,
): Computed {
	const state = new Map([["", compareKey(payload)]]);
	return {
		event,
		full: payload as Record<string, unknown>,
		state,
		diff: (prev) => (prev.get("") === state.get("") ? null : payload),
	};
}

function list(
	event: "tree" | "children",
	head: Record<string, unknown>,
	items: TreeNode[],
): Computed {
	const state = new Map(items.map((n) => [n.id, compareKey(n)]));
	const ids = items.map((n) => n.id);
	state.set("", JSON.stringify(ids));
	const full: ListUpdate<TreeNode> = { full: true, items, total: items.length };
	return {
		event,
		full: { ...head, ...full },
		state,
		diff: (prev) => {
			const changed = items.filter((n) => prev.get(n.id) !== state.get(n.id));
			const removed = [...prev.keys()].filter(
				(id) => id !== "" && !state.has(id),
			);
			if (!changed.length && !removed.length && prev.get("") === state.get(""))
				return null;
			return {
				...head,
				items: changed,
				removed,
				order: ids,
				total: items.length,
			};
		},
	};
}

function safe<T>(fn: () => T, fallback: T): T {
	try {
		return fn();
	} catch {
		return fallback;
	}
}

function compute(key: string): Computed | null {
	const [kind, a = "", b = "", c = "", d = ""] = JSON.parse(key) as [
		TopicKind,
		...string[],
	];
	switch (kind) {
		case "attention":
			return whole("attention", attention());
		case "tree":
			return list(
				"tree",
				{ group: a, filter: b },
				treeNodes(a as TreeGroup, b || undefined),
			);
		case "children":
			return list(
				"children",
				{ nodeId: a, filter: b },
				safe(() => childNodes(a, b || undefined), []),
			);
		case "agent": {
			const ag = agentById.get(a);
			return whole("agent", {
				id: a,
				agent: ag && ag.status !== "offline" ? row(ag) : null,
			});
		}
		case "query": {
			const rows = matching(a);
			return whole("query", {
				selector: a,
				total: rows.length,
				machines: new Set(rows.map((r) => r.machineId)).size,
				totals: wakeTotals(rows),
			});
		}
		case "results": {
			const offset = Number(c) || 0;
			const limit = Number(d) || 50;
			const all = sortAgents(matching(a), b as AgentSort);
			return whole("results", {
				selector: a,
				sort: b as AgentSort,
				offset,
				limit,
				items: all.slice(offset, offset + limit).map(row),
				total: all.length,
				machines: new Set(all.map((x) => x.machineId)).size,
			});
		}
		case "receipts": {
			const s = sent.get(a);
			return whole(
				"receipts",
				s
					? { messageId: a, ...receiptsOf(s) }
					: { messageId: a, missing: true },
			);
		}
		case "transcript":
			return null;
		case "queue":
			return whole("queue", { ...queueList(a) });
	}
}

function frame(stream: Stream, event: ServerEventName, data: unknown) {
	return `id: ${BOOT_ID}.${stream.id}.${++seq}\nevent: ${event}\ndata: ${JSON.stringify(data)}\n\n`;
}

function write<K extends ServerEventName>(
	stream: Stream,
	event: K,
	data: ServerEvents[K],
) {
	if (event === "transcript") {
		const agent = (data as { agent: string }).agent;
		// A quiet transcript sends no live events: only its pages show it.
		if (transcriptQuiet.has(agent)) return;
		if (stream.push)
			transcriptFrames.set(agent, (transcriptFrames.get(agent) ?? 0) + 1);
	}
	stream.push?.(frame(stream, event, data));
}

/** Sends one stream the current state of a topic (`full: true`). */
function snapshot(stream: Stream, key: string, resuming = false) {
	const c = compute(key);
	if (!c) {
		// A transcript has no snapshot (the app pages it); on a resume, say so.
		const [, agent] = JSON.parse(key) as [string, string];
		stream.topics.set(key, null);
		if (resuming)
			write(stream, "gap", { reason: "expired", topic: "transcript", agent });
		return;
	}
	stream.topics.set(key, c.state);
	stream.push?.(frame(stream, c.event, { ...c.full, full: true }));
}

function setSubscription(stream: Stream, sub: Subscription) {
	const next = topicsOf(sub);
	stream.sub = sub;
	for (const key of [...stream.topics.keys()])
		if (!next.includes(key)) stream.topics.delete(key);
	for (const key of next) if (!stream.topics.has(key)) snapshot(stream, key);
}

/** Recomputes every topic of a stream and sends what changed. */
function refresh(stream: Stream) {
	for (const [key, prev] of stream.topics) {
		if (prev === null) continue;
		const c = compute(key);
		if (!c) continue;
		const diff = c.diff(prev);
		stream.topics.set(key, c.state);
		if (diff) stream.push?.(frame(stream, c.event, { ...diff, full: false }));
	}
}

function openStream(req: Request): Response {
	const last = req.headers.get("last-event-id");
	const m = last ? /^([\w-]+)\.([\w-]+)\.(\d+)$/.exec(last.trim()) : null;
	const existing = m && m[1] === BOOT_ID ? streams.get(m[2]!) : undefined;
	const stream: Stream = existing ?? {
		id: `s${Math.floor(rand() * 1e12).toString(36)}`,
		sub: EMPTY_SUB,
		topics: new Map(),
		push: null,
		detachedAt: 0,
	};
	streams.set(stream.id, stream);
	const encoder = new TextEncoder();
	let ping: ReturnType<typeof setInterval> | undefined;
	const detach = () => {
		clearInterval(ping);
		if (stream.push === push) {
			stream.push = null;
			stream.detachedAt = Date.now();
		}
	};
	let controllerRef: ReadableStreamDefaultController<Uint8Array> | null = null;
	const push = (chunk: string) => {
		try {
			controllerRef?.enqueue(encoder.encode(chunk));
		} catch {
			detach();
		}
	};
	const body = new ReadableStream<Uint8Array>({
		start(controller) {
			controllerRef = controller;
			stream.push = push;
			stream.close = () => {
				detach();
				try {
					controller.close();
				} catch {}
			};
			stream.detachedAt = 0;
			write(stream, "ready", {
				streamId: stream.id,
				bootId: BOOT_ID,
				resumed: Boolean(existing),
			});
			if (existing) {
				// No replay log here: every topic gets a fresh snapshot (the
				// daemon's path for topics whose events were pruned).
				for (const key of [...stream.topics.keys()])
					snapshot(stream, key, true);
			} else {
				if (last) write(stream, "gap", { reason: "expired" });
				setSubscription(stream, EMPTY_SUB);
			}
			ping = setInterval(() => push(": keepalive\n\n"), 15_000);
		},
		cancel() {
			detach();
		},
	});
	req.signal.addEventListener("abort", detach);
	return new Response(body, {
		headers: {
			"Content-Type": "text/event-stream; charset=utf-8",
			"X-Accel-Buffering": "no",
		},
	});
}

const SUB_KEYS = new Set([
	"expanded",
	"window",
	"session",
	"query",
	"results",
	"receipts",
	"changes",
	"subagents",
	"queue",
	"git",
]);

function parseSubscription(raw: unknown): Subscription {
	if (!raw || typeof raw !== "object" || Array.isArray(raw))
		throw badRequest("the body must be a JSON object");
	const o = raw as Record<string, unknown>;
	for (const k of Object.keys(o))
		if (!SUB_KEYS.has(k)) throw badRequest(`request: unrecognized key "${k}"`);
	const strings = (k: string) => {
		const v = o[k] ?? [];
		if (!Array.isArray(v) || !v.every((x) => typeof x === "string"))
			throw badRequest(`${k}: expected an array of strings`);
		return v as string[];
	};
	const nullableString = (k: string) => {
		const v = o[k] ?? null;
		if (v !== null && typeof v !== "string")
			throw badRequest(`${k}: expected a string or null`);
		return v as string | null;
	};
	return {
		expanded: strings("expanded"),
		window: (o.window ?? null) as Subscription["window"],
		session: nullableString("session"),
		query: nullableString("query"),
		results: (o.results ?? null) as Subscription["results"],
		receipts: strings("receipts"),
		changes: (o.changes ?? null) as Subscription["changes"],
		subagents: strings("subagents"),
		queue: strings("queue"),
		git: strings("git"),
	};
}

type RealtimeChange =
	| { action: "status"; id: string; status: "busy" | "idle" }
	/** A finished or failed turn the operator should hear about (`notify`). */
	| {
			action: "turn";
			id: string;
			kind: "finished" | "failed";
			summary?: TurnSummary;
	  }
	/** A plan usage limit warning (`limit`), as the daemon sends it. */
	| { action: "limit"; warning: LimitWarning }
	/** This node holds a push subscription for `endpoint` (no passkey ceremony in tests). */
	| { action: "push-subscription"; endpoint: string }
	| {
			action: "add-agent";
			name: string;
			machine?: string;
			project?: string;
			/** Random (weighted) when absent. */
			harness?: string;
	  }
	/** A permission prompt for `tool` (Bash when absent). */
	| { action: "needs-you"; id: string; tool?: string }
	/** An interaction of one kind (question, plan, confirm, select, input). */
	| { action: "interaction"; id: string; kind: string; summaryId?: string }
	| { action: "codex-plan-proposal"; id: string; planId: string; text: string }
	/** The agent's own screen answered its pending prompt first. */
	| { action: "answered-locally"; id: string }
	/**
	 * A prompt only the terminal can answer; `expired`: the app's time to
	 * answer its relayed Bash prompt ran out first.
	 */
	| { action: "terminal"; id: string; expired?: boolean }
	| {
			action: "transcript";
			id: string;
			text: string;
			/** Default "assistant"; "user" or "peer" (with `from`) for bubbles. */
			role?: "assistant" | "user" | "peer";
			from?: string;
	  }
	/**
	 * The agent's transcript page says no transcript was found (`missing`)
	 * until set to null, as the daemon does before a session file is written
	 * or located. `quiet: true` stops its live events (until `quiet: false`
	 * or `restore`), so only the not-found poll can show it.
	 */
	| {
			action: "transcript-missing";
			id: string;
			missing: "not_found" | "no_session" | "unsupported" | null;
			quiet?: boolean;
	  }
	/** The agent edits a file in its worktree (the diff viewer goes live). */
	| { action: "changes"; id: string; path: string; line: string }
	/**
	 * New session lines on this machine: token counts times `scale`, and a
	 * `usage` notice to every stream (as the daemon's scanner sends it).
	 */
	| { action: "usage"; scale?: number }
	/**
	 * The agent's git state moved (`set`, as `POST /__mock/git` takes it): a
	 * `git` notice to the streams watching its git status (`all`: to every
	 * stream, as a branch or PR change goes).
	 */
	| {
			action: "git";
			id: string;
			set?: Parameters<typeof gitControl>[1]["set"];
			all?: boolean;
	  }
	/**
	 * A machine joined, left or changed version: a `machines` notice to every
	 * stream; `problem` is what this machine's next doctor run finds.
	 */
	| { action: "machines"; problem?: string | null }
	| {
			action: "receipt";
			state: ReceiptState;
			detail?: string;
			reply?: string;
			messageId?: string;
	  }
	| { action: "controls"; id: string; revision?: string }
	| { action: "session-title"; id: string; title: string | null }
	| { action: "session-rekey"; from: string; to: string }
	| { action: "session-notice"; notice: ServerEvents["sessionNotice"] }
	| { action: "restore" };

/** Transcripts the `transcript-missing` change holds back, by agent id. */
const transcriptHolds = new Map<
	string,
	"not_found" | "no_session" | "unsupported"
>();

/** Agents whose transcript sends no live events (`transcript-missing` `quiet`). */
const transcriptQuiet = new Set<string>();
/** Live transcript frames sent to open streams, by agent (`GET /__mock/transcript-frames`). */
const transcriptFrames = new Map<string, number>();

/** What realtime changes touched, so `restore` puts the fixtures back. */
const rtSaved = new Map<string, MockAgent>();
const rtAdded = new Set<MockAgent>();
function rtTouch(a: MockAgent) {
	if (!rtSaved.has(a.id) && !rtAdded.has(a))
		rtSaved.set(a.id, {
			...a,
			approval: a.approval ? { ...a.approval } : undefined,
		});
	return a;
}

/** Applies one change and pushes what it changed to every open stream now. */
function realtime(raw: unknown) {
	const c = raw as RealtimeChange;
	const now = Date.now();
	let out: Record<string, unknown> = { ok: true };
	switch (c.action) {
		case "controls": {
			rtTouch(agentOr404(c.id)).controlsRevision = c.revision;
			break;
		}
		case "status": {
			const a = rtTouch(agentOr404(c.id));
			a.status = c.status;
			a.needs = undefined;
			a.approval = undefined;
			a.statusSince = now;
			a.lastActive = now;
			// Keep it where the test put it (no random churn).
			a.fixed = true;
			break;
		}
		case "turn": {
			const a = agentOr404(c.id);
			// The daemon's text (src/service/push-copy.ts), as the toast shows it.
			const { title, body } = turnNotice(
				c.kind,
				a.id,
				{ name: a.name, project: a.project ?? null, machine: null },
				"",
				c.summary,
				now,
			);
			const n = { kind: c.kind, agentId: a.id, at: now, title, body };
			for (const s of streams.values()) s.push?.(frame(s, "notify", n));
			// The token a push would carry (sw.js resolves it on tap).
			const ref = `ref-${turnRefs.size + 1}`;
			turnRefs.set(ref, a.id);
			out = { ok: true, ref };
			break;
		}
		case "limit": {
			for (const s of streams.values()) s.push?.(frame(s, "limit", c.warning));
			break;
		}
		case "push-subscription": {
			pushPrefs.set(c.endpoint, pushPrefs.get(c.endpoint) ?? {});
			break;
		}
		case "add-agent": {
			const m = machineByName.get(c.machine ?? "studio");
			if (!m) throw notFound(`no machine ${c.machine}`);
			const a = makeAgent(m, c.project ?? "apparish", {
				name: c.name,
				...(c.harness ? { harness: c.harness } : {}),
				status: "idle",
				fixed: true,
				lastActive: now,
				statusSince: now,
			});
			rtAdded.add(a);
			out = { ok: true, id: a.id };
			break;
		}
		case "needs-you": {
			const a = rtTouch(agentOr404(c.id));
			a.status = "needs-you";
			a.needs = "approval";
			a.approval = makeApproval(a, c.tool ?? "Bash");
			a.statusSince = now;
			a.fixed = true;
			break;
		}
		case "interaction": {
			const a = rtTouch(agentOr404(c.id));
			a.status = "needs-you";
			a.needs = "approval";
			a.approval = makeInteraction(a, c.kind);
			a.attentionSummaryId = c.summaryId;
			a.statusSince = now;
			a.fixed = true;
			out = { ok: true, requestId: a.approval.requestId };
			break;
		}
		case "codex-plan-proposal":
			codexPlans.set(agentOr404(c.id).id, { id: c.planId, text: c.text });
			break;
		case "terminal": {
			const a = rtTouch(agentOr404(c.id));
			a.status = "needs-you";
			a.needs = "terminal";
			a.approval = undefined;
			a.expiredApproval = c.expired
				? {
						...makeApproval(a, "Bash"),
						createdAt: now - 540_000,
						expiresAt: now,
						state: "expired",
						outcome: "Expired: the agent's own prompt decides",
					}
				: undefined;
			a.statusSince = now;
			a.fixed = true;
			break;
		}
		case "answered-locally": {
			const a = rtTouch(agentOr404(c.id));
			if (!a.approval) throw notFound("no pending prompt");
			const t = new Date().toLocaleTimeString([], {
				hour: "2-digit",
				minute: "2-digit",
			});
			a.approval = {
				...a.approval,
				state: "answered-locally",
				outcome: `Answered on ${a.machine} · ${t}`,
			};
			a.needs = undefined;
			a.status = "busy";
			pushApproval(a.approval);
			break;
		}
		case "transcript": {
			const a = agentOr404(c.id);
			const e = appendLine(a, c.text, c.role, c.from ? { from: c.from } : {});
			for (const s of streams.values())
				if (s.push && s.sub.session === a.id)
					write(s, "transcript", { agent: a.id, events: [e] });
			out = { ok: true, event: e.id };
			break;
		}
		case "transcript-missing": {
			const a = agentOr404(c.id);
			if (c.missing === null) transcriptHolds.delete(a.id);
			else transcriptHolds.set(a.id, c.missing);
			if (c.quiet === true) transcriptQuiet.add(a.id);
			else if (c.quiet === false) transcriptQuiet.delete(a.id);
			break;
		}
		case "changes": {
			const a = agentOr404(c.id);
			if (!editChanges(a, c.path, c.line)) throw notFound("no repo");
			for (const s of streams.values()) {
				const w = s.sub.changes;
				if (s.push && w?.agent === a.id)
					write(s, "changes", changesSummary(a, w.mode));
				// The worktree moved: its git status watchers hear it too.
				if (s.push && s.sub.git?.includes(a.id))
					write(s, "git", { agentId: a.id });
			}
			out = { ok: true };
			break;
		}
		case "usage": {
			if (c.scale !== undefined) mockUsage({ scale: c.scale });
			for (const s of streams.values())
				if (s.push) write(s, "usage", { at: now });
			break;
		}
		case "git": {
			const a = agentOr404(c.id);
			if (c.set) gitControl(a, { set: c.set });
			for (const s of streams.values())
				if (s.push && (c.all || s.sub.git?.includes(a.id)))
					write(s, "git", { agentId: a.id });
			break;
		}
		case "machines": {
			if (c.problem !== undefined) mockDiagnostics({ problem: c.problem });
			for (const s of streams.values())
				if (s.push) write(s, "machines", { at: now });
			break;
		}
		case "receipt": {
			const s = c.messageId ? sent.get(c.messageId) : [...sent.values()].at(-1);
			if (!s) throw notFound("no sent message");
			for (const [agentId, r] of s.receipts) {
				s.plan.set(agentId, []);
				r.state = c.state;
				r.detail = c.detail ?? null;
				r.updatedAt = now;
				if (c.reply) r.reply = c.reply;
			}
			out = { ok: true, messageId: s.message.id };
			break;
		}
		case "session-title":
			conversationTitles.set(agentOr404(c.id).id, c.title);
			break;
		case "session-rekey":
			for (const stream of streams.values())
				write(stream, "sessionRekey", { from: c.from, to: c.to });
			break;
		case "session-notice":
			// Simulate notices already in flight during a session switch.
			for (const stream of streams.values())
				write(stream, "sessionNotice", c.notice);
			break;
		case "restore": {
			conversationTitles.clear();
			codexPlans.clear();
			transcriptHolds.clear();
			transcriptQuiet.clear();
			fileEdits.clear();
			mockIntegrations = defaultMockIntegrations();
			resetChanges();
			resetGit();
			resetPrReview();
			seedObservatory();
			seedMockRooms();
			seedMockFlightDeck();
			seedMockHitlAndGuardrails();
			for (const a of rtAdded) {
				agents.splice(agents.indexOf(a), 1);
				agentById.delete(a.id);
			}
			rtAdded.clear();
			for (const [id, saved] of rtSaved) {
				const a = agentById.get(id);
				if (a)
					Object.assign(a, saved, {
						approval: saved.approval,
						attentionSummaryId: saved.attentionSummaryId,
						needs: saved.needs,
					});
			}
			rtSaved.clear();
			break;
		}
		default:
			throw badRequest("unknown action");
	}
	for (const s of streams.values()) if (s.push) refresh(s);
	return out;
}

const STATUSES: MockAgent["status"][] = ["busy", "idle"];
const codexPlans = new Map<string, { id: string; text: string }>();
function mutate(now: number) {
	if (!LIVE) return;
	for (let i = 0; i < 12; i++) {
		const a = agents[Math.floor(rand() * agents.length)]!;
		if (a.fixed || a.status === "offline" || a.status === "needs-you") continue;
		const s = STATUSES[Math.floor(rand() * 2)]!;
		if (s !== a.status) {
			a.status = s;
			a.statusSince = now;
		}
		a.lastActive = now;
	}
}

setInterval(() => {
	const now = Date.now();
	mutate(now);
	advanceReceipts(now);
	for (const [id, s] of streams) {
		if (!s.push) {
			if (now - s.detachedAt > RETAIN_MS) streams.delete(id);
			continue;
		}
		refresh(s);
		const session = s.sub.session;
		if (session && STREAM) {
			const a = agentById.get(session);
			if (
				a?.hasTranscript &&
				!transcriptHolds.has(a.id) &&
				// A page held back (a slow home node) has nothing to stream onto yet.
				!faults.rules.some(
					(f) => f.hold && f.path === `/agents/${a.id}/transcript`,
				) &&
				a.status !== "offline" &&
				(a.fixed ? a !== FIX.xss : true)
			) {
				const events = transcriptStep(a);
				if (events.length) write(s, "transcript", { agent: a.id, events });
			}
		}
	}
}, 700);

function broadcastAttention() {
	const c = compute(topicKey("attention"))!;
	for (const s of streams.values()) {
		if (!s.push) continue;
		const prev = s.topics.get(topicKey("attention"));
		if (!prev) continue;
		const diff = c.diff(prev);
		s.topics.set(topicKey("attention"), c.state);
		if (diff) s.push(frame(s, "attention", { ...diff, full: false }));
	}
}

// A new approval shows up now and then, so the needs-you path stays live.
if (LIVE)
	setInterval(() => {
		const cand = agents.filter((a) => !a.fixed && a.status === "busy");
		const a = cand[Math.floor(rand() * cand.length)];
		if (!a) return;
		a.status = "needs-you";
		a.needs = "approval";
		a.approval = makeApproval(a, "Bash");
		a.statusSince = Date.now();
		broadcastAttention();
	}, 45000);

// ------------------------------------------------------------- approvals

// Real passkey checks (the daemon's own code), with passkeys in memory. The
// relying party is the host the page was opened on: WebAuthn needs a name,
// so open the mock on http://localhost:<port> to approve.
const passkeys = new Passkeys(new MemoryPasskeyStore());

// Passkey sessions with the daemon's own code; sessions kept in a Map.
const sessionMeta = new Map<string, string>();
const userSessions = new UserSessions({
	passkeys,
	store: {
		metaByPrefix: (prefix) =>
			[...sessionMeta]
				.filter(([k]) => k.startsWith(prefix))
				.map(([key, value]) => ({ key, value })),
		metaSet: (key, value) => {
			sessionMeta.set(key, value);
		},
		metaDelete: (key) => {
			sessionMeta.delete(key);
		},
	},
});

/**
 * Mock only: which device a request comes from, by its user agent (the
 * daemon asks Tailscale). A phone or tablet runs no pulsar; anything else
 * is this computer ("studio"), which does.
 */
type MockDevice = Extract<Principal, { kind: "human" }> & {
	nodeId: string;
	pulsarNode: boolean;
};
function deviceOf(req: Request): MockDevice {
	const ua = req.headers.get("user-agent") ?? "";
	const phone = /iPhone|iPad|Android/.test(ua);
	return {
		kind: "human",
		login: LOGIN,
		name: "You",
		node: phone ? "iphone" : "studio",
		nodeId: phone ? "iphone" : "studio",
		os: phone ? (/Android/.test(ua) ? "android" : "iOS") : "macOS",
		pulsarNode: !phone,
	};
}

/** The passkey session a request's bearer token names (like the daemon). */
function sessionOf(req: Request): UserSessionInfo | null {
	const token = /^Bearer\s+(\S+)$/i.exec(
		req.headers.get("authorization") ?? "",
	)?.[1];
	return token ? userSessions.check(token, LOGIN, deviceOf(req).nodeId) : null;
}

function requireSession(req: Request) {
	if (!sessionOf(req))
		throw new ApiError(
			401,
			"session_required",
			"prove you're human first (Prove Human, Face ID / Touch ID)",
		);
}
/**
 * Acting ops (src/service/acting.ts), as the daemon checks them: an agent
 * on this machine (no `/` in its id) or no `machine` needs the passkey
 * session; one on "another machine" (an address, or a `machine`) needs an
 * assertion over this mock's `/acting/options` challenge for exactly that
 * op, target and params. Feature routes call it before acting.
 */
async function requireActing(
	req: Request,
	op: string,
	target: { agent?: string; machine?: string },
	params: unknown,
	assertion: unknown,
) {
	const remote = target.agent ? !!splitAddress(target.agent) : !!target.machine;
	if (!remote) return requireSession(req);
	if (assertion === undefined)
		throw new ApiError(
			401,
			"session_required",
			"this action on another machine needs Face ID / Touch ID for that action",
		);
	const url = new URL(req.url);
	try {
		await passkeys.verifyAct(
			LOGIN,
			{ rpId: url.hostname, origins: [url.origin] },
			{ op, target: actTarget(target), digest: actDigest(params) },
			assertion,
		);
	} catch (e) {
		if (e instanceof RpcError)
			throw new ApiError(RPC_STATUS[e.code] ?? 400, e.code, e.message);
		throw e;
	}
}

/** The target an acting challenge names (the home node's local id, or `machine:`). */
const actTarget = (t: { agent?: string }) =>
	t.agent ? t.agent.slice(t.agent.indexOf("/") + 1) : "machine:";

const ATTACH_STATUS: Record<string, number> = {
	not_found: 404,
	gone: 410,
	conflict: 409,
	too_large: 413,
	unreachable: 503,
};

const RPC_STATUS: Record<string, number> = {
	bad_assertion: 403,
	bad_request: 400,
	conflict: 409,
	no_passkey: 409,
	forbidden: 403,
	not_found: 404,
	rate_limited: 429,
	decided: 409,
};

/** A security notice to every open stream (the daemon's `security` event). */
function security(kind: SecurityNotice["kind"], message: string) {
	const notice: SecurityNotice = {
		kind,
		message,
		node: "studio",
		at: Date.now(),
	};
	for (const st of streams.values()) st.push?.(frame(st, "security", notice));
}

const vapid = generateVapidKeys();
/** Agent tokens of finish/fail pushes (`GET /push/turns/:ref`). */
const turnRefs = new Map<string, string>();
/** Finish/fail settings by push endpoint (the daemon keeps them on the subscription row). */
const pushPrefs = new Map<
	string,
	{
		turns?: "off" | "errors" | "notify" | "sound" | "both";
		inApp?: boolean;
		previews?: boolean;
		commandApprovals?: boolean;
	}
>();

function findApproval(id: string) {
	const a = agents.find((x) => x.approval?.requestId === id);
	if (!a?.approval) throw notFound(`no approval ${id}`);
	return { agent: a, approval: a.approval };
}

const DECISIONS = ["allow-once", "allow-session", "deny", "answer"] as const;

/** An approval change to every open stream (the daemon's `approval` event). */
function pushApproval(approval: Approval) {
	for (const st of streams.values())
		st.push?.(frame(st, "approval", { approval }));
}

function binding(
	approval: Approval,
	decision: ApprovalDecision,
	note?: string,
	answer?: InteractionAnswer | null,
): ApprovalBinding {
	return {
		requestId: approval.requestId,
		inputHash: approval.inputHash,
		agentId: approval.agentId,
		decision,
		grantHash:
			decision === "allow-session"
				? canonicalJson(approval.sessionRules ?? [])
				: "",
		noteHash:
			decision === "answer" && answer
				? answerHash(answer)
				: decision === "deny" && note
					? createHash("sha256").update(note.slice(0, 2000)).digest("hex")
					: "",
		expiresAt: approval.expiresAt,
	};
}

/** The daemon's session decision rule (see `Approvals.verifySessionDecision`). */
function sessionSigner(
	req: Request,
	approval: Approval,
	decision: ApprovalDecision,
	body: { inputHash?: unknown; sessionRules?: unknown },
) {
	if (approval.requestId.includes("/"))
		throw new ApiError(
			403,
			"bad_assertion",
			"a prompt on another machine needs that machine's passkey signature",
		);
	const s = sessionOf(req);
	if (!s)
		throw new ApiError(
			401,
			"session_required",
			"answering needs a passkey session or a passkey signature",
		);
	if (body.inputHash !== approval.inputHash)
		throw new ApiError(
			403,
			"bad_assertion",
			"the prompt's input differs from the card that was answered",
		);
	if (
		decision === "allow-session" &&
		canonicalJson(body.sessionRules ?? null) !==
			canonicalJson(approval.sessionRules ?? null)
	)
		throw new ApiError(
			403,
			"bad_assertion",
			"the rules differ from the ones the card listed",
		);
	return { method: "passkey session" };
}

async function approvalRoute(
	req: Request,
	url: URL,
	seg: string[],
	POST: boolean,
): Promise<Response> {
	const rp = { rpId: url.hostname, origins: [url.origin] };
	const me = deviceOf(req);
	if (POST && seg[1] === "register" && seg[2] === "options") {
		const body = (await jsonBody(req)) as { label?: string };
		const options = await passkeys.registrationOptions(LOGIN, rp, {
			label: String(body.label ?? "browser"),
		});
		return json({ options });
	}
	if (POST && seg[1] === "register" && seg[2] === "verify") {
		const body = (await jsonBody(req)) as { response?: unknown };
		const info = await passkeys.verifyRegistration(LOGIN, rp, body.response);
		security("passkey-added", `New passkey '${info.label}' added on studio`);
		return json({ ...info, ...userSessions.issue(LOGIN, info.label, me) });
	}
	if (seg[0] === "passkeys" && !POST && seg.length === 1)
		return json({ items: passkeys.list() });
	if (seg[0] === "passkeys" && POST && seg[2] === "remove") {
		requireSession(req);
		const label = passkeys.list().find((k) => k.id === seg[1])?.label;
		if (!passkeys.remove(seg[1]!)) throw notFound("no such passkey");
		security("passkey-removed", `Passkey '${label}' removed on studio`);
		return json({ ok: true });
	}
	if (seg[0] !== "approvals" || !seg[1]) throw notFound("no such endpoint");
	const { agent, approval } = findApproval(seg[1]);
	if (!POST && seg.length === 2) return json(approval);
	const body = (await jsonBody(req)) as {
		decision?: ApprovalDecision;
		note?: string;
		answer?: unknown;
		assertion?: unknown;
		inputHash?: unknown;
		sessionRules?: unknown;
	};
	const decision = body.decision;
	if (!decision || !DECISIONS.includes(decision))
		throw badRequest("decision: allow-once, allow-session, deny or answer");
	const isPermission = (approval.kind ?? "permission") === "permission";
	if (isPermission === (decision === "answer"))
		throw badRequest(
			isPermission
				? "a permission prompt takes allow-once, allow-session or deny"
				: `this ${approval.kind} takes decision "answer"`,
		);
	let answer: InteractionAnswer | null = null;
	if (decision === "answer" && approval.prompt) {
		try {
			answer = cleanAnswer(body.answer, approval.prompt);
		} catch (e) {
			throw badRequest((e as Error).message);
		}
	}
	if (POST && seg[2] === "options") {
		if (approval.outcome)
			throw new ApiError(409, "decided", approval.outcome, { approval });
		if (!passkeys.has(LOGIN, rp)) return json({ register: true });
		const options = await passkeys.assertionOptions(
			LOGIN,
			rp,
			binding(approval, decision, body.note, answer),
		);
		return json({ options });
	}
	if (POST && seg[2] === "decide") {
		if (approval.outcome) return json({ won: false, approval });
		// Like the daemon: a local prompt may be decided with the request's
		// passkey session, bound to the card's input hash (and listed rules).
		const signed =
			body.assertion === undefined
				? sessionSigner(req, approval, decision, body)
				: await passkeys.verifyAssertion(
						LOGIN,
						rp,
						binding(approval, decision, body.note, answer),
						body.assertion,
					);
		rtTouch(agent);
		// Like the daemon: the device that proved (this request's node), not
		// the passkey's label (a synced passkey keeps its first device's name).
		const signer = {
			method:
				signed.method === "passkey session"
					? signed.method
					: proverMethod(me.os),
			device: proverLabel(me) ?? "browser",
		};
		if (answer) {
			const t = new Date().toLocaleTimeString([], {
				hour: "2-digit",
				minute: "2-digit",
			});
			const done: Approval = {
				...approval,
				answer,
				state: answerApproves(answer, approval.prompt ?? null)
					? "allowed"
					: "denied",
				outcome: `${answerLabel(answer, approval.prompt ?? null)} by You · ${signer.method} on ${signer.device} · ${t}`,
			};
			// Kept (decided) so a second answer from another device loses.
			agent.approval = done;
			agent.needs = undefined;
			agent.status = "busy";
			agent.statusSince = Date.now();
			pushApproval(done);
			broadcastAttention();
			return json({ won: true, approval: done });
		}
		const t = new Date().toLocaleTimeString([], {
			hour: "2-digit",
			minute: "2-digit",
		});
		const what =
			decision === "deny"
				? "Denied"
				: decision === "allow-session"
					? "Allowed for session"
					: "Allowed once";
		const done: Approval = {
			...approval,
			state: decision === "deny" ? "denied" : "allowed",
			outcome: `${what} by You · ${signer.method} on ${signer.device} · ${t}`,
		};
		// The studio fixture always needs you, so every run (and screenshot) sees it pending.
		if (agent !== FIX.auth) {
			agent.status = "busy";
			agent.needs = undefined;
			agent.approval = undefined;
			agent.statusSince = Date.now();
			pushApproval(done);
		}
		broadcastAttention();
		return json({ won: true, approval: done });
	}
	throw notFound("no such endpoint");
}

// ------------------------------------------------------------------ HTTP

const SECURITY_HEADERS: Record<string, string> = {
	"Content-Security-Policy": CSP,
	"X-Content-Type-Options": "nosniff",
	"Referrer-Policy": "no-referrer",
	"X-Frame-Options": "DENY",
	"Cross-Origin-Opener-Policy": "same-origin",
};

function json(data: unknown, status = 200) {
	return new Response(JSON.stringify(data), {
		status,
		headers: { "Content-Type": "application/json" },
	});
}

function apiError(e: ApiError) {
	return json(
		{ error: { code: e.code, message: e.message }, ...e.extra },
		e.status,
	);
}

async function jsonBody(req: Request): Promise<unknown> {
	try {
		return await req.json();
	} catch {
		throw badRequest("the body must be JSON");
	}
}

function agentOr404(id: string) {
	const a = agentById.get(id);
	if (!a) throw notFound(`no agent ${id}`);
	return a;
}

const RECEIPT_STATES = Object.keys(RECEIPT_ORDER) as ReceiptState[];

let identityOutage = { left: 0, eventsOnly: false };

/** App load reports received, and how (`GET /__mock/client-errors`). */
let clientErrors = new ClientErrors();
const clientErrorLog: { report: ClientErrorReport; beacon: boolean }[] = [];

/**
 * Mock only (`POST /__mock/faults`): a slow or failing network for the
 * optimistic-rendering tests. Each rule matches a method and a path prefix
 * (under /api/v1) and applies to its next `count` requests (default all);
 * the first rule with requests left wins:
 * `beforeMs` waits before handling, `afterMs` handles and then waits (the
 * echo can win the race), `fail` answers that status without handling,
 * `failAfter` handles and then answers that status (a lost response).
 * `hold` (a name) keeps the request waiting until the test releases that
 * name (`POST /__mock/release {hold}`); `GET /__mock/held?hold=` says how
 * many wait, so a test can check what shows while a request is pending,
 * with no timing budget.
 * `echoMs` delays the echo of a send to one live agent into its
 * transcript (as its harness records the push; at once by default).
 * `echoHold` (a name) keeps that echo back until the test releases the
 * name, like `hold`, so the echo surely lands after the send's response.
 * `{}` clears all.
 */
interface FaultRule {
	method?: string;
	path: string;
	count?: number;
	beforeMs?: number;
	afterMs?: number;
	fail?: number;
	failAfter?: number;
	hold?: string;
}
/** Held requests by name: how many wait, and how to let them go. */
const holds = new Map<
	string,
	{ waiting: number; release: () => void; gate: Promise<void> }
>();
function holdFor(name: string) {
	let h = holds.get(name);
	if (!h) {
		let release = () => {};
		const gate = new Promise<void>((r) => {
			release = r;
		});
		h = { waiting: 0, release, gate };
		holds.set(name, h);
	}
	return h;
}
let faults: { rules: FaultRule[]; echoMs: number; echoHold?: string } = {
	rules: [],
	echoMs: 0,
};
/** Real sends by clientId (the daemon's idempotent retry). */
const sentByClientId = new Map<string, SendDone>();

function faultFor(req: Request, path: string): FaultRule | null {
	// Rules name paths as written (`/agents/claude:abc/transcript`); the app
	// sends ids percent-encoded.
	let plain = path;
	try {
		plain = decodeURIComponent(path);
	} catch {}
	const r = faults.rules.find(
		(f) =>
			(f.count ?? 1) > 0 &&
			(!f.method || f.method === req.method) &&
			(path.startsWith(f.path) || plain.startsWith(f.path)),
	);
	if (!r) return null;
	if (r.count !== undefined) r.count--;
	return r;
}

const faultError = (status: number) =>
	new ApiError(status, "mock_fault", `injected failure (${status})`);

async function route(
	req: Request,
	url: URL,
	faulted = false,
): Promise<Response> {
	const path = url.pathname.slice("/api/v1".length);
	const sameOrigin = req.headers.get("sec-fetch-site") === "same-origin";
	const exempt =
		(req.method === "GET" &&
			(path === "/hello" ||
				(sameOrigin &&
					(path === "/events" ||
						path === "/qr" ||
						/^\/hitl\/[^/]+\/visual$/.test(path))))) ||
		// A load report sent as a beacon (as src/transport/http.ts).
		(req.method === "POST" && sameOrigin && path === "/client-errors");
	if (req.headers.get("x-pulsar") !== "1" && !exempt)
		throw new ApiError(
			403,
			"missing_header",
			"API calls need the X-Pulsar: 1 header",
		);
	const q = url.searchParams;
	const seg = path.split("/").filter(Boolean).map(decodeURIComponent);
	const GET = req.method === "GET";
	const POST = req.method === "POST";
	const PUT = req.method === "PUT";

	// Mock only: the next `count` requests (or only event streams) answer
	// like a daemon whose Tailscale identity lookup is slow; `drop` closes
	// the open streams so they reconnect into it.
	if (POST && path === "/__mock/identity") {
		const b = (await jsonBody(req)) as {
			count: number;
			eventsOnly?: boolean;
			drop?: boolean;
		};
		identityOutage = { left: b.count, eventsOnly: b.eventsOnly === true };
		if (b.drop) for (const s of streams.values()) s.close?.();
		return json({ ok: true });
	}
	if (POST && path === "/__mock/faults") {
		const b = (await jsonBody(req)) as Partial<typeof faults>;
		faults = {
			rules: b.rules ?? [],
			echoMs: b.echoMs ?? 0,
			...(b.echoHold ? { echoHold: b.echoHold } : {}),
		};
		// Clearing the rules lets every held request and echo go.
		if (!faults.rules.length && !faults.echoHold) {
			for (const h of holds.values()) h.release();
			holds.clear();
		}
		return json({ ok: true });
	}
	if (POST && path === "/__mock/release") {
		const b = (await jsonBody(req)) as { hold: string };
		holds.get(b.hold)?.release();
		holds.delete(b.hold);
		return json({ ok: true });
	}
	// Mock only: live transcript frames an agent's viewers were sent, and
	// how many open streams follow it.
	if (GET && path === "/__mock/transcript-frames")
		return json({
			frames: transcriptFrames.get(q.get("id") ?? "") ?? 0,
			// Open streams following it (the app's query is then covered).
			watching: [...streams.values()].filter(
				(st) => st.push && st.sub.session === q.get("id"),
			).length,
		});
	if (GET && path === "/__mock/held")
		return json({ waiting: holds.get(q.get("hold") ?? "")?.waiting ?? 0 });
	const fault =
		faulted || path.startsWith("/__mock/") ? null : faultFor(req, path);
	if (fault) {
		if (fault.hold) {
			const h = holdFor(fault.hold);
			h.waiting++;
			await h.gate;
			h.waiting--;
		}
		if (fault.beforeMs) await Bun.sleep(fault.beforeMs);
		if (fault.fail) throw faultError(fault.fail);
		if (fault.afterMs || fault.failAfter) {
			const res = await route(req, url, true);
			if (fault.afterMs) await Bun.sleep(fault.afterMs);
			if (fault.failAfter) throw faultError(fault.failAfter);
			return res;
		}
	}
	if (
		identityOutage.left > 0 &&
		!path.startsWith("/__mock/") &&
		(!identityOutage.eventsOnly || path === "/events")
	) {
		identityOutage.left--;
		return new Response(
			JSON.stringify({
				error: {
					code: "identity_unavailable",
					message: "the Tailscale identity lookup timed out; try again",
				},
			}),
			{
				status: 503,
				headers: { "Content-Type": "application/json", "Retry-After": "1" },
			},
		);
	}

	const buildMockHello = () => {
		const rp = { rpId: url.hostname, origins: [url.origin] };
		const me = deviceOf(req);
		return {
			...hello(),
			// Which mock this is: the e2e worker that started it checks it
			// (e2e/infra.ts), so a port collision fails loudly.
			...(process.env.PULSAR_E2E_TOKEN
				? { e2eToken: process.env.PULSAR_E2E_TOKEN }
				: {}),
			you: { login: LOGIN, node: me.node, name: me.name },
			session: sessionOf(req),
			canSession: passkeys.has(LOGIN, rp),
			persistSession: !me.pulsarNode,
			...(servedBuild() ? { webBuild: servedBuild() } : {}),
		};
	};
	if (GET && path === "/hello") return json(buildMockHello());
	if (GET && path === "/bootstrap") {
		const group =
			enumParam(q, "group", ["machines", "projects"] as const) ?? "machines";
		const sort = enumParam(q, "sort", TREE_SORTS);
		const tree = page(
			treeNodes(group, q.get("filter"), sort),
			q.get("cursor"),
			intParam(q, "limit", 50, 500),
		);
		const recent = {
			items: sortAgents(
				agents.filter((a) => a.status !== "offline" && !a.softArchived),
				"recent",
			)
				.slice(0, 10)
				.map(row),
		};
		return json({
			hello: buildMockHello(),
			tree,
			attention: attention(),
			recent,
		});
	}
	if (POST && (path === "/session/options" || path === "/session/verify")) {
		const rp = { rpId: url.hostname, origins: [url.origin] };
		const body = (await jsonBody(req)) as {
			device?: string;
			requestId?: string;
			assertion?: unknown;
		};
		try {
			const me = deviceOf(req);
			return json(
				path === "/session/options"
					? await userSessions.options(LOGIN, rp, body.device, me.nodeId)
					: await userSessions.verify(
							LOGIN,
							rp,
							{ requestId: body.requestId, assertion: body.assertion },
							me,
						),
			);
		} catch (e) {
			if (e instanceof RpcError)
				throw new ApiError(RPC_STATUS[e.code] ?? 400, e.code, e.message);
			throw e;
		}
	}
	if (GET && path === "/sessions")
		return json({ sessions: userSessions.list(LOGIN) });
	if (POST && seg[0] === "sessions" && seg[2] === "revoke") {
		if (!userSessions.revoke(LOGIN, seg[1]!)) throw notFound("no such session");
		return json({ ok: true });
	}
	if (GET && path === "/tree") {
		const group =
			enumParam(q, "group", ["machines", "projects"] as const) ?? "machines";
		const sort = enumParam(q, "sort", TREE_SORTS);
		return json(
			page(
				treeNodes(group, q.get("filter"), sort),
				q.get("cursor"),
				intParam(q, "limit", 50, 500),
			),
		);
	}
	if (GET && seg[0] === "tree" && seg[2] === "children" && seg.length === 3) {
		const sort = enumParam(q, "sort", TREE_SORTS);
		return json(
			page(
				childNodes(seg[1]!, q.get("filter"), sort),
				q.get("cursor"),
				intParam(q, "limit", 100, 1000),
			),
		);
	}
	if (GET && path === "/catch-up")
		return json({
			requests: attention().items,
			items: agents
				.filter(
					(a) =>
						a.status === "idle" &&
						(a.rollingSummary || a.activity) &&
						(mockRead.get(a.id) ?? 0) < a.lastActive,
				)
				.map((a) => ({
					id: a.id,
					name: a.name,
					project: a.project,
					machine: a.machine,
					at: a.lastActive,
					text: a.rollingSummary ?? a.activity,
					files: 0,
				})),
		});
	if (POST && path === "/catch-up/read") {
		const { id, at } = (await req.json()) as { id: string; at: number };
		mockRead.set(id, Math.max(at, mockRead.get(id) ?? 0));
		return json({ ok: true });
	}
	if (GET && path === "/project-overlaps")
		return json({ items: [], skipped: 0 });
	if (GET && path === "/attention") return json(attention());
	if (GET && path === "/recent")
		return json({
			items: sortAgents(
				agents.filter((a) => a.status !== "offline" && !a.softArchived),
				"recent",
			)
				.slice(0, intParam(q, "limit", 10, 50))
				.map(row),
		});
	if (GET && path === "/agents") {
		const sort = enumParam(q, "sort", AGENT_SORTS) ?? "attention";
		const archived =
			enumParam(q, "archived", ["exclude", "include", "only"] as const) ??
			"exclude";
		let filtered = matching(q.get("selector"), archived !== "exclude");
		if (archived === "exclude")
			filtered = filtered.filter((a) => !a.softArchived);
		else if (archived === "only")
			filtered = filtered.filter((a) => !!a.softArchived);
		const all = sortAgents(filtered, sort);
		const p = page(all, q.get("cursor"), intParam(q, "limit", 50, 500));
		const body: AgentsPage = {
			...p,
			items: p.items.map(row),
			machines: new Set(all.map((a) => a.machineId)).size,
			totals: wakeTotals(all),
		};
		return json(body);
	}
	// Subagents: never in /agents; their own list, page and transcript.
	if (
		GET &&
		seg[0] === "agents" &&
		seg[2] === "subagents" &&
		seg.length === 3
	) {
		const a = agentOr404(seg[1]!);
		return json(
			subagentList(a.id) ?? { agentId: a.id, items: [], total: 0, running: 0 },
		);
	}
	if (GET && seg[0] === "subagents" && seg.length === 2) {
		const sub = subagentById(seg[1]!);
		if (!sub) throw notFound(`no subagent ${seg[1]}`);
		return json(sub);
	}
	if (
		GET &&
		seg[0] === "agents" &&
		seg[2] === "transcript" &&
		seg.length === 3 &&
		seg[1]!.includes("/sub:")
	) {
		const t = subagentTranscript(seg[1]!);
		if (!t) throw notFound(`no agent ${seg[1]}`);
		return json(t);
	}
	if (GET && seg[0] === "agents" && seg.length === 2) {
		const a = agentOr404(seg[1]!);
		if (a.status === "offline") throw notFound(`no agent ${seg[1]}`);
		return json(row(a));
	}
	// Images: same-origin, X-Pulsar required; 404 unknown id, 415 disallowed type.
	if (
		GET &&
		seg[0] === "agents" &&
		seg[2] === "transcript" &&
		seg[3] === "images" &&
		seg[4]
	) {
		const a = agentOr404(seg[1]!);
		const owner = findImage(a, seg[4]);
		if (!owner) throw notFound(`no image ${seg[4]}`);
		if (seg[4].endsWith("#img9"))
			throw new ApiError(
				415,
				"unsupported_media",
				"only PNG, JPEG, GIF and WebP images are served",
			);
		if (seg[4].includes("#doc"))
			return new Response(SAMPLE_PDF, {
				headers: {
					"Content-Type": "application/pdf",
					"Content-Disposition": "inline",
					"X-Content-Type-Options": "nosniff",
					"Content-Security-Policy": "sandbox; default-src 'none'",
				},
			});
		return new Response(owner.role === "tool" ? SCREENSHOT : CHART, {
			headers: {
				"Content-Type": "image/png",
				"Content-Disposition": "inline",
				"Cache-Control": "private, max-age=3600",
			},
		});
	}
	if (
		GET &&
		seg[0] === "agents" &&
		seg[2] === "transcript" &&
		seg.length === 3
	) {
		const a = agentOr404(seg[1]!);
		const held = transcriptHolds.get(a.id);
		if (held)
			return json({
				events: [],
				cursor: null,
				available: false,
				missing: held,
			});
		if (!a.hasTranscript)
			return json({
				events: [],
				cursor: null,
				available: false,
				missing: "unsupported",
			});
		const m = machineByName.get(a.machineId)!;
		// Simulated federation: a sleeping machine can't serve its transcripts.
		if (m.link === "asleep" || m.link === "daemon-down")
			throw new ApiError(504, "unreachable", `${a.machine} is unreachable`, {
				machine: a.machine,
			});
		const cursor = q.get("cursor");
		if (cursor !== null && !/^\d+$/.test(cursor))
			throw new ApiError(400, "bad_cursor", "bad cursor");
		return json(transcriptPage(a, cursor));
	}
	if (GET && seg[0] === "agents" && seg[2] === "changes") {
		const id = seg[1]!;
		const child = subagentById(id);
		const owner = agentOr404(child?.canReadChanges ? child.parentId : id);
		const a = child ? { ...owner, id, name: child.name } : owner;
		const mode = q.get("mode") ?? "worktree";
		if (mode !== "worktree" && mode !== "base")
			throw badRequest("mode: expected worktree or base");
		if (seg.length === 3) return json(changesSummary(a, mode));
		if (seg[3] === "file" && seg.length === 4) {
			const path = q.get("path");
			if (!path) throw badRequest("path: required");
			const d = changeFile(a, mode, path);
			if (!d) throw notFound(`no change to ${path}`);
			return json(d);
		}
	}
	// Attachments: the manifest is the acting op; then each file's bytes.
	if (seg[0] === "agents" && seg[2] === "attachments") {
		const id = seg[1]!;
		const child = subagentById(id);
		if (child?.messaging.mode !== "direct" || child.state === "done")
			agentOr404(id);
		try {
			if (POST && seg.length === 3) {
				const b = (await jsonBody(req)) as {
					manifest?: unknown;
					assertion?: unknown;
				};
				await requireActing(
					req,
					"attachments.upload",
					{ agent: id },
					b.manifest ?? null,
					b.assertion,
				);
				return json(openUpload(id, b.manifest));
			}
			if (GET && seg.length === 5)
				return json(fileProgress(id, seg[3]!, Number(seg[4])));
			if (req.method === "PUT" && seg.length === 5) {
				const offset = req.headers.get("Upload-Offset");
				return json(
					putFile(
						id,
						seg[3]!,
						Number(seg[4]),
						new Uint8Array(await req.arrayBuffer()),
						offset === null ? undefined : Number(offset),
					),
				);
			}
		} catch (e) {
			if (e instanceof RpcError)
				throw new ApiError(ATTACH_STATUS[e.code] ?? 400, e.code, e.message);
			throw e;
		}
	}
	if (GET && seg[0] === "agents" && seg[2] === "files" && seg.length === 3) {
		const id = seg[1]!;
		const child = subagentById(id);
		if (!child) agentOr404(id);
		return json({
			agent: id,
			available: true,
			items: searchFiles(q.get("q") ?? ""),
		});
	}
	// The file viewer & editor (web/mock/files.ts): reads + optimistic hash-guarded writes.
	if (GET && seg[0] === "agents" && seg[2] === "files" && seg.length === 4) {
		const id = seg[1]!;
		if (!subagentById(id)?.cwd) agentOr404(id);
		if (seg[3] === "tree") return json(mockTree(id, q.get("path") ?? ""));
		if (seg[3] === "content") {
			const path = q.get("path");
			if (!path) throw badRequest("path: required");
			if (q.get("raw") !== "1") {
				const base = mockContent(id, path, q.get("reveal") === "1");
				const edited = fileEdits.get(`${id}\0${path}`);
				if (edited !== undefined && !looksSecret(path)) {
					return json({
						agent: id,
						path,
						available: true,
						kind: "text" as const,
						size: Buffer.byteLength(edited, "utf8"),
						repoPath: path,
						text: edited,
						hash: sha256(edited),
					});
				}
				if (
					base.available &&
					base.kind === "text" &&
					!base.truncated &&
					typeof base.text === "string"
				) {
					return json({ ...base, hash: sha256(base.text) });
				}
				return json(base);
			}
			const image = mockImage(path);
			if (!image)
				throw new ApiError(
					415,
					"unsupported_media",
					"the file is not an image",
				);
			return new Response(image as Uint8Array<ArrayBuffer>, {
				headers: {
					"Content-Type": "image/png",
					"Content-Disposition": "inline",
					"X-Content-Type-Options": "nosniff",
					"Content-Security-Policy": "sandbox; default-src 'none'",
				},
			});
		}
	}
	if (
		POST &&
		seg[0] === "agents" &&
		seg[2] === "files" &&
		seg[3] === "write" &&
		seg.length === 4
	) {
		const id = seg[1]!;
		if (!subagentById(id)?.cwd) agentOr404(id);
		const body = await jsonBody(req);
		if (!body || typeof body !== "object" || Array.isArray(body))
			throw badRequest("the body must be an object");
		const { assertion, ...rest } = body as Record<string, unknown>;
		let p: ReturnType<typeof fileWriteParams>;
		try {
			p = fileWriteParams(rest);
		} catch (e) {
			if (e instanceof RpcError)
				throw new ApiError(RPC_STATUS[e.code] ?? 400, e.code, e.message);
			throw e;
		}
		await requireActing(req, "files.write", { agent: id }, rest, assertion);
		if (p.path.split("/").includes(".git") || looksSecret(p.path))
			throw new ApiError(
				403,
				"forbidden",
				"Refusing to write to a protected or secret file.",
			);
		const key = `${id}\0${p.path}`;
		const edited = fileEdits.get(key);
		const existing =
			edited !== undefined
				? { kind: "text", text: edited }
				: mockContent(id, p.path, true);
		const currentHash =
			existing.kind === "text" && typeof existing.text === "string"
				? sha256(existing.text)
				: null;
		if (
			p.expectedHash &&
			currentHash &&
			p.expectedHash !== currentHash &&
			!p.force
		)
			throw new ApiError(
				409,
				"conflict",
				"File changed on disk since you loaded it.",
			);
		fileEdits.set(key, p.content);
		const res: FileWriteResult = {
			path: p.path,
			size: Buffer.byteLength(p.content, "utf8"),
			hash: sha256(p.content),
			savedAt: Date.now(),
		};
		return json(res);
	}
	// New agent (features/launch): web/mock/launch.ts.
	const launched = await launchRoute(req, url, seg, {
		requireActing,
		broadcast: (s) => {
			for (const st of streams.values()) write(st, "launch", s);
		},
		local: LOCAL,
		error: (status, code, message) => new ApiError(status, code, message),
		stepMs: Number(process.env.PULSAR_MOCK_LAUNCH_MS ?? 600),
	});
	if (launched !== null) return json(launched);
	// PR review (web/mock/prreview.ts): reads, and the four acting ops.
	if (
		seg[0] === "agents" &&
		seg[2] === "git" &&
		(["review", "comment", "reply", "resolve"].includes(seg[3]!) ||
			(seg[3] === "review" && seg[4] === "file"))
	) {
		const raw = seg[1]!;
		const a = agentOr404(
			raw.includes("/") ? raw.slice(raw.indexOf("/") + 1) : raw,
		);
		try {
			if (GET && seg[3] === "review" && seg.length === 4)
				return json(prReview(a));
			if (GET && seg[3] === "review" && seg[4] === "file") {
				const p = url.searchParams.get("path");
				if (!p) throw badRequest("path: required");
				return json(prReviewFile(a, p));
			}
			if (POST && seg.length === 4) {
				const body = await jsonBody(req);
				if (!body || typeof body !== "object" || Array.isArray(body))
					throw badRequest("the body must be an object");
				const { assertion, ...params } = body as Record<string, unknown>;
				await requireActing(
					req,
					`git.${seg[3]}`,
					{ agent: raw },
					params,
					assertion,
				);
				return json(prReviewAct(a, seg[3]!, params));
			}
		} catch (e) {
			if (e instanceof GitMockError)
				throw new ApiError(e.status, e.code, e.message);
			throw e;
		}
	}
	// Mock only: the gh account wrote the PR or not; fail the next write.
	if (POST && path === "/__mock/prreview") {
		const b = (await jsonBody(req)) as { agent: string } & Parameters<
			typeof prReviewControl
		>[1];
		const named = agents.filter((x) => x.name === b.agent);
		const a = named.find((x) => x.fixed) ?? named[0];
		if (!a) throw notFound(`no agent ${b.agent}`);
		return json(prReviewControl(a, b));
	}
	// Git actions (web/mock/git.ts). An agent address (`<machine>/<id>`)
	// stands for an agent on another machine: its acts need that machine's
	// passkey check, like the daemon's home-node proof.
	if (seg[0] === "agents" && seg[2] === "git" && seg.length === 4) {
		const raw = seg[1]!;
		const a = agentOr404(
			raw.includes("/") ? raw.slice(raw.indexOf("/") + 1) : raw,
		);
		try {
			if (GET && seg[3] === "status")
				return json(gitStatus(a, changesSummary(a, "worktree")));
			if (GET && seg[3] === "pr") return json(gitPrDetails(a));
			if (POST && seg[3] === "suggest") {
				const body = (await jsonBody(req)) as { kind?: unknown } | null;
				const kind = body?.kind === "pr" ? "pr" : "commit";
				const suggested: GitSuggestResult =
					kind === "pr"
						? {
								source: mockIntegrations.llm.configured ? "llm" : "heuristic",
								...(mockIntegrations.llm.configured
									? { model: mockIntegrations.llm.model }
									: {}),
								title: "Fix token refresh race with logout",
								body: "## Summary\n- Serialize token refresh with Mutex\n- Prevent stale session writes on logout",
							}
						: {
								source: mockIntegrations.llm.configured ? "llm" : "heuristic",
								...(mockIntegrations.llm.configured
									? {
											model: mockIntegrations.llm.model,
											message:
												"fix(auth): serialize token refresh to avoid logout race",
										}
									: { message: "Update auth refresh and tests" }),
							};
				return json(suggested);
			}
			if (POST && seg[3] === "merge") {
				const body = await jsonBody(req);
				if (!body || typeof body !== "object" || Array.isArray(body))
					throw badRequest("the body must be an object");
				const { assertion, ...params } = body as Record<string, unknown>;
				await requireActing(
					req,
					"git.merge",
					{ agent: raw },
					params,
					assertion,
				);
				const method =
					params.method === "merge" ||
					params.method === "rebase" ||
					params.method === "squash"
						? params.method
						: "squash";
				const status = gitStatus(a, changesSummary(a, "worktree"));
				const prd = gitPrDetails(a);
				const branch = status.branch;
				if (!branch || status.onDefault)
					throw new GitMockError(
						409,
						"git_refused",
						"Switch to a feature branch before merging.",
					);
				const deleteBranch = params.deleteBranch !== false;
				const removeWorktree = Boolean(params.removeWorktree);
				if (prd.pr) {
					gitControl(a, {
						set: {
							pr: { ...prd.pr, state: "merged" },
						},
					});
				}
				const res: GitMergeResult = {
					ok: true,
					method,
					via: "gh",
					branch,
					target: status.defaultBranch ?? "main",
					prNumber: prd.pr?.number ?? null,
					branchDeleted: deleteBranch,
					worktreeRemoved: removeWorktree,
					message: prd.pr
						? `Merged PR #${prd.pr.number} (${branch} -> ${status.defaultBranch ?? "main"})`
						: `Merged ${branch} -> ${status.defaultBranch ?? "main"}`,
				};
				return json(res);
			}
			if (POST && ["commit", "push", "pr"].includes(seg[3]!)) {
				const body = await jsonBody(req);
				if (!body || typeof body !== "object" || Array.isArray(body))
					throw badRequest("the body must be an object");
				const { assertion, ...params } = body as Record<string, unknown>;
				await requireActing(
					req,
					`git.${seg[3]}`,
					{ agent: raw },
					params,
					assertion,
				);
				const s = changesSummary(a, "worktree");
				if (!s.available)
					throw new ApiError(
						409,
						"git_refused",
						"The agent's folder is not a git worktree.",
					);
				if (seg[3] === "commit") return json(gitCommit(a, s, params));
				if (seg[3] === "push") return json(gitPush(a, params));
				return json(gitCreatePr(a, params));
			}
		} catch (e) {
			if (e instanceof GitMockError)
				throw new ApiError(e.status, e.code, e.message);
			throw e;
		}
	}
	if (
		POST &&
		seg[0] === "agents" &&
		seg[2] === "controls" &&
		seg[3] === "plan"
	) {
		const raw = seg[1]!;
		const a = agentOr404(splitAddress(raw)?.localId ?? raw);
		const { assertion, planId } = (await jsonBody(req)) as {
			assertion?: unknown;
			planId?: unknown;
		};
		if (typeof planId !== "string") throw badRequest("planId must be a string");
		await requireActing(
			req,
			"agents.plan",
			{ agent: raw },
			{ planId },
			assertion,
		);
		if (codexPlans.get(a.id)?.id !== planId || a.approval?.state === "pending")
			return json({
				agentId: raw,
				result: "blocked",
				via: "codex-app-server",
				detail: "This plan is no longer available.",
			});
		codexPlans.delete(a.id);
		return json({ agentId: raw, result: "ok", via: "codex-app-server" });
	}
	// Modes and slash commands (web/mock/controls.ts): reads, and two acting
	// ops (Prove Human here, the home node's check for an address).
	if (
		seg[0] === "agents" &&
		seg.length === 3 &&
		["modes", "commands", "mode", "command"].includes(seg[2]!)
	) {
		const raw = seg[1]!;
		const path = splitAddress(raw)?.localId ?? raw;
		const child = subagentById(path);
		const childCommand =
			child?.canCommands && (seg[2] === "commands" || seg[2] === "command");
		const a = childCommand ? null : agentOr404(path);
		if (childCommand && GET && seg[2] === "commands")
			return json({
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
		if (GET && seg[2] === "modes") {
			const codexPlan =
				a?.approval?.state !== "pending" && codexPlans.get(path);
			return json({ ...mockModes(a!), ...(codexPlan ? { codexPlan } : {}) });
		}
		if (GET && seg[2] === "commands") return json(mockCommands(a!));
		if (POST && (seg[2] === "mode" || seg[2] === "command")) {
			const key = seg[2] === "mode" ? "mode" : "line";
			const body = await jsonBody(req);
			if (!body || typeof body !== "object" || Array.isArray(body))
				throw badRequest("the body must be an object");
			const { assertion, ...rest } = body as Record<string, unknown>;
			const value = rest[key];
			if (typeof value !== "string")
				throw badRequest(`${key} must be a string`);
			await requireActing(
				req,
				seg[2] === "mode" ? "agents.mode" : "agents.command",
				{ agent: raw },
				{ [key]: value },
				assertion,
			);
			if (childCommand) {
				if (value.trim() !== "/child-check")
					throw badRequest("unknown child command");
				ranCommands.push({ agent: raw, line: value });
				return json({ agentId: raw, result: "ok", via: "acp" });
			}
			return json(
				seg[2] === "mode" ? mockSetMode(a!, value) : mockRun(a!, value),
			);
		}
	}
	if (GET && path === "/__mock/commands") return json(ranCommands);
	// The issue card (web/mock/issues.ts); an address stands for a remote agent.
	if (GET && seg[0] === "agents" && seg[2] === "issue" && seg.length === 3) {
		const raw = seg[1]!;
		const a = agentOr404(
			raw.includes("/") ? raw.slice(raw.indexOf("/") + 1) : raw,
		);
		return json(issueDetails(a, raw));
	}
	// Mock only: how gh answers the issue card next.
	if (POST && path === "/__mock/issue")
		return json(issueControl((await jsonBody(req)) as { mode?: unknown }));
	// Mock only: change an agent's git state, or fail its next action.
	if (POST && path === "/__mock/git") {
		const b = (await jsonBody(req)) as { agent: string } & Parameters<
			typeof gitControl
		>[1];
		// By name; a fixed fixture first (random agents can share a name).
		const named = agents.filter((x) => x.name === b.agent);
		const a = named.find((x) => x.fixed) ?? named[0];
		if (!a) throw notFound(`no agent ${b.agent}`);
		return json(gitControl(a, b));
	}
	// The queue strip (web/mock/queue.ts). Someone else's message needs the
	// acting check (Prove Human here, the home node's for an address).
	if (seg[0] === "agents" && seg[2] === "queue") {
		const raw = seg[1]!;
		if (!subagentById(raw))
			agentOr404(raw.includes("/") ? raw.slice(raw.indexOf("/") + 1) : raw);
		try {
			if (GET && seg.length === 3) return json(queueList(raw));
			if (POST && seg.length === 5) {
				const action = seg[4] as "withdraw" | "promote" | "edit";
				if (!["withdraw", "promote", "edit"].includes(action))
					throw notFound("no such endpoint");
				const b = (await jsonBody(req)) as {
					body?: unknown;
					assertion?: unknown;
				};
				const r = await queueAct(raw, seg[3]!, action, b?.body, () =>
					requireActing(
						req,
						`queue.${action}`,
						{ agent: raw },
						{ messageId: seg[3] },
						b?.assertion,
					),
				);
				for (const st of streams.values()) if (st.push) refresh(st);
				return json(r);
			}
		} catch (e) {
			if (e instanceof QueueMockError)
				throw new ApiError(e.status, e.code, e.message);
			throw e;
		}
	}
	// Mock only: seed or clear queue strips (the e2e tests).
	if (POST && path === "/__mock/queue") {
		const b = (await jsonBody(req)) as {
			reset?: boolean;
			agent?: string;
			items?: SeedItem[];
		};
		if (b.reset) queueReset();
		let agentId: string | undefined;
		if (b.agent) {
			const named = agents.filter((x) => x.name === b.agent);
			const a = subagentById(b.agent) ?? named.find((x) => x.fixed) ?? named[0];
			if (!a) throw notFound(`no agent ${b.agent}`);
			agentId = a.id;
			for (const item of b.items ?? []) enqueue(a.id, item);
		}
		for (const st of streams.values()) if (st.push) refresh(st);
		return json({ ok: true, agentId });
	}
	// Mock only: a stand-in acting op (the web client's api.acting flow).
	if (POST && path === "/__mock/acting") {
		const b = (await jsonBody(req)) as {
			op: string;
			agent?: string;
			machine?: string;
			params?: unknown;
			assertion?: unknown;
		};
		await requireActing(
			req,
			b.op,
			{
				...(b.agent ? { agent: b.agent } : {}),
				...(b.machine ? { machine: b.machine } : {}),
			},
			b.params ?? null,
			b.assertion,
		);
		return json({ ok: true, op: b.op });
	}
	// App load reports (as src/transport/http.ts): kept for doctor's note
	// and for the tests (`GET /__mock/client-errors`, `{reset}` clears).
	if (POST && path === "/client-errors") {
		const text = await req.text();
		const report =
			text.length <= CLIENT_ERROR_MAX_BYTES ? parseClientError(text) : null;
		if (!report) throw badRequest("not a load report");
		if (!clientErrors.add(report))
			throw new ApiError(429, "rate_limited", "too many load reports");
		clientErrorLog.push({
			report,
			beacon: req.headers.get("x-pulsar") !== "1",
		});
		return new Response(null, { status: 204 });
	}
	if (GET && path === "/__mock/client-errors") return json(clientErrorLog);
	if (POST && path === "/__mock/client-errors") {
		clientErrors = new ClientErrors();
		clientErrorLog.length = 0;
		return json({ ok: true });
	}
	// Diagnostics: the pool at once, then each machine (web/mock/diagnostics.ts).
	if (GET && path === "/diagnostics") return json(diagnosticsList());
	if (GET && seg[0] === "diagnostics" && seg.length === 2) {
		const refresh = q.get("refresh");
		if (refresh !== null && refresh !== "0" && refresh !== "1")
			throw badRequest("refresh: 0 or 1");
		const note = clientErrorNote(clientErrors.summary());
		const m = await machineDiagnostics(
			seg[1]!,
			note ? [{ group: "daemon", level: "note", ...note }] : [],
		);
		if (!m) throw notFound("no such machine in the pool");
		return json(m);
	}
	if (POST && path === "/__mock/diagnostics")
		return json(
			mockDiagnostics(
				(await jsonBody(req)) as Parameters<typeof mockDiagnostics>[0],
			),
		);
	// Token usage (web/mock/usage.ts).
	if (GET && path === "/usage") {
		const period = q.get("period") ?? "7d";
		if (!["24h", "7d", "30d", "90d"].includes(period))
			throw badRequest("period: 24h, 7d, 30d or 90d");
		return json(
			usageReport(period as UsagePeriod, Number(q.get("tz") ?? 0) || 0),
		);
	}
	if (GET && seg[0] === "agents" && seg[2] === "usage" && seg.length === 3)
		return json(agentUsage(agentOr404(seg[1]!)));
	if (PUT && path === "/usage/prices") {
		const b = (await jsonBody(req)) as {
			model?: string;
			price?: Record<string, number> | null;
		};
		if (!b.model || b.price === undefined) throw badRequest("model, price");
		try {
			return json(setPrice(b.model, b.price));
		} catch (e) {
			throw badRequest((e as Error).message);
		}
	}
	// Plan usage limits and when to warn (web/mock/usage.ts).
	if (GET && path === "/usage/limits") return json(usageLimits());
	if (PUT && path === "/usage/limits") {
		try {
			return json(setLimitSettings((await jsonBody(req)) as object));
		} catch (e) {
			throw badRequest((e as Error).message);
		}
	}
	// Mock only: no usage at all, the defaults back, or other limit readings.
	if (POST && path === "/__mock/usage")
		return json(
			mockUsage((await jsonBody(req)) as Parameters<typeof mockUsage>[0]),
		);
	// The home node's challenge for an acting op on another machine.
	if (POST && path === "/acting/options") {
		const body = (await jsonBody(req)) as {
			op?: string;
			agent?: string;
			machine?: string;
			params?: unknown;
		};
		if (!body.op) throw badRequest("op: required");
		const remote = body.agent ? !!splitAddress(body.agent) : !!body.machine;
		if (!remote)
			throw badRequest(
				"an action on this machine uses your passkey session; no options needed",
			);
		const rp = { rpId: url.hostname, origins: [url.origin] };
		return json(
			await passkeys.actOptions(LOGIN, rp, {
				op: body.op,
				target: actTarget(body),
				digest: actDigest(body.params ?? null),
			}),
		);
	}
	// M1 Observatory: Profiles, Control Policy, Scripts, Fork, Archive/Unarchive.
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
	if (req.method === "PATCH" && seg[0] === "profiles" && seg.length === 2) {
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
	if (req.method === "DELETE" && seg[0] === "profiles" && seg.length === 2) {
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
	if (GET && path === "/settings/integrations") return json(mockIntegrations);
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
				mockIntegrations = {
					...mockIntegrations,
					llm: defaultMockIntegrations().llm,
				};
			} else {
				mockIntegrations = {
					...mockIntegrations,
					llm: {
						configured: Boolean(llm.apiKey) || mockIntegrations.llm.configured,
						baseUrl: llm.baseUrl ?? mockIntegrations.llm.baseUrl,
						model: llm.model ?? mockIntegrations.llm.model,
						source:
							llm.apiKey || mockIntegrations.llm.configured ? "file" : "none",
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
				mockIntegrations = {
					...mockIntegrations,
					forges: {
						...mockIntegrations.forges,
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
				mockIntegrations = {
					...mockIntegrations,
					forges: {
						...mockIntegrations.forges,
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
										mockIntegrations.forges.jira.configured,
									baseUrl:
										forges.jiraBaseUrl ?? mockIntegrations.forges.jira.baseUrl,
									email: forges.jiraEmail ?? mockIntegrations.forges.jira.email,
									source:
										forges.jiraApiToken ||
										mockIntegrations.forges.jira.configured
											? "file"
											: "none",
								},
					},
				};
			}
		}
		return json(mockIntegrations);
	}
	if (GET && path === "/settings/control-policy")
		return json({ policy: mockControlPolicy });
	if (PUT && path === "/settings/control-policy") {
		requireSession(req);
		const b = (await jsonBody(req)) as { policy?: AgentControlPolicy };
		if (
			b.policy !== "confirm" &&
			b.policy !== "auto-owned" &&
			b.policy !== "deny"
		)
			throw badRequest("policy: confirm, auto-owned, or deny");
		mockControlPolicy = b.policy;
		return json({ policy: mockControlPolicy });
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
	// M2 Observatory: Checkpoints, Commit Attribution, Git Why, Fleet Status.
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
	if (
		POST &&
		seg[0] === "agents" &&
		seg[2] === "terminals" &&
		seg.length === 3
	) {
		const raw = seg[1]!;
		const a = agentOr404(raw);
		const b = (await jsonBody(req).catch(() => ({}))) as TerminalOpenParams & {
			assertion?: unknown;
		};
		const mode: TerminalMode = b.mode === "attach" ? "attach" : "shell";
		const cols =
			typeof b.cols === "number" && Number.isFinite(b.cols) && b.cols > 0
				? Math.round(b.cols)
				: 80;
		const rows =
			typeof b.rows === "number" && Number.isFinite(b.rows) && b.rows > 0
				? Math.round(b.rows)
				: 24;
		await requireActing(
			req,
			"terminal.open",
			{ agent: raw },
			{ mode, cols, rows },
			b.assertion,
		);
		const id = `term_${Date.now().toString(36)}_${++mockTermSeq}`;
		const info: TerminalSessionInfo = {
			id,
			agentId: a.id,
			agentName: a.name,
			machine: a.machine,
			cwd: a.project ? `/workspace/${a.project}` : "/workspace/repo",
			mode,
			tmuxPane: mode === "attach" ? "%1" : null,
			cols,
			rows,
			createdAt: Date.now(),
			alive: true,
			exitCode: null,
		};
		const banner = `\u001b[32mpulsar\u001b[0m terminal ready (${mode}) — ${a.name}\r\n$ `;
		mockTerminals.set(id, {
			info,
			buffer: banner,
			lineBuf: "",
			lastWasCr: false,
			listeners: new Set(),
		});
		return json({ terminal: info });
	}
	if (GET && seg[0] === "terminals" && seg.length === 1) {
		return json({
			items: [...mockTerminals.values()].map((t) => t.info),
		});
	}
	if (
		GET &&
		seg[0] === "terminals" &&
		seg[2] === "stream" &&
		seg.length === 3
	) {
		const term = mockTerminals.get(seg[1]!);
		if (!term) throw notFound("No such terminal session.");
		const encoder = new TextEncoder();
		let ping: ReturnType<typeof setInterval> | undefined;
		let listener: ((event: string, data: unknown) => void) | undefined;
		const cleanup = () => {
			clearInterval(ping);
			if (listener) term.listeners.delete(listener);
			listener = undefined;
		};
		const body = new ReadableStream<Uint8Array>({
			start(controller) {
				const send = (ev: string, data: unknown) => {
					try {
						controller.enqueue(
							encoder.encode(`event: ${ev}\ndata: ${JSON.stringify(data)}\n\n`),
						);
					} catch {
						cleanup();
					}
				};
				listener = (ev, data) => {
					if (ev === "close") {
						cleanup();
						try {
							controller.close();
						} catch {}
						return;
					}
					send(ev, data);
					if (ev === "exit") {
						cleanup();
						try {
							controller.close();
						} catch {}
					}
				};
				term.listeners.add(listener);
				send("ready", { terminal: term.info, snapshot: term.buffer });
				if (!term.info.alive) {
					send("exit", { exitCode: term.info.exitCode ?? 0 });
					cleanup();
					try {
						controller.close();
					} catch {}
					return;
				}
				ping = setInterval(() => {
					try {
						controller.enqueue(encoder.encode(": keepalive\n\n"));
					} catch {
						cleanup();
					}
				}, 15_000);
			},
			cancel() {
				cleanup();
			},
		});
		req.signal.addEventListener("abort", cleanup);
		return new Response(body, {
			headers: {
				"Content-Type": "text/event-stream; charset=utf-8",
				"X-Accel-Buffering": "no",
			},
		});
	}
	if (
		POST &&
		seg[0] === "terminals" &&
		seg[2] === "input" &&
		seg.length === 3
	) {
		const term = mockTerminals.get(seg[1]!);
		if (!term) throw notFound("No such terminal session.");
		const b = (await jsonBody(req).catch(() => ({}))) as { data?: unknown };
		if (typeof b.data !== "string") throw badRequest("data: string required");
		let out = "";
		const flushOut = () => {
			if (out) {
				appendTerminalChunk(term, out);
				out = "";
			}
		};
		for (const ch of b.data) {
			if (!term.info.alive) break;
			if (ch === "\n" && term.lastWasCr) {
				term.lastWasCr = false;
				continue;
			}
			term.lastWasCr = ch === "\r";
			if (ch === "\x03") {
				term.lineBuf = "";
				out += "^C\r\n$ ";
			} else if (ch === "\x04") {
				if (term.lineBuf === "") {
					out += "\r\nlogout\r\n";
					flushOut();
					term.info.alive = false;
					term.info.exitCode = 0;
					emitTerminal(term, "exit", { exitCode: 0 });
					break;
				}
			} else if (ch === "\x0c") {
				out += `\u001b[2J\u001b[H$ ${term.lineBuf}`;
			} else if (ch === "\x7f" || ch === "\b") {
				if (term.lineBuf.length > 0) {
					term.lineBuf = term.lineBuf.slice(0, -1);
					out += "\b\u001b[K";
				}
			} else if (ch === "\r" || ch === "\n") {
				const cmd = term.lineBuf.trim();
				term.lineBuf = "";
				if (!cmd) {
					out += "\r\n$ ";
				} else if (cmd.startsWith("echo ")) {
					out += `\r\n${cmd.slice(5)}\r\n$ `;
				} else if (cmd === "pwd") {
					out += `\r\n${term.info.cwd ?? "/workspace/repo"}\r\n$ `;
				} else if (cmd === "clear") {
					out += "\u001b[2J\u001b[H$ ";
				} else if (cmd === "exit") {
					out += "\r\nlogout\r\n";
					flushOut();
					term.info.alive = false;
					term.info.exitCode = 0;
					emitTerminal(term, "exit", { exitCode: 0 });
					break;
				} else {
					out += `\r\n${cmd}\r\n$ `;
				}
			} else if (ch >= " " || ch === "\t") {
				term.lineBuf += ch;
				out += ch;
			}
		}
		flushOut();
		return json({ ok: true });
	}
	if (
		POST &&
		seg[0] === "terminals" &&
		seg[2] === "resize" &&
		seg.length === 3
	) {
		const term = mockTerminals.get(seg[1]!);
		if (!term) throw notFound("No such terminal session.");
		const b = (await jsonBody(req).catch(() => ({}))) as {
			cols?: unknown;
			rows?: unknown;
		};
		if (typeof b.cols === "number" && Number.isFinite(b.cols) && b.cols > 0)
			term.info.cols = Math.round(b.cols);
		if (typeof b.rows === "number" && Number.isFinite(b.rows) && b.rows > 0)
			term.info.rows = Math.round(b.rows);
		return json({ ok: true });
	}
	if (req.method === "DELETE" && seg[0] === "terminals" && seg.length === 2) {
		const term = mockTerminals.get(seg[1]!);
		if (!term) throw notFound("No such terminal session.");
		term.info.alive = false;
		emitTerminal(term, "close", {});
		mockTerminals.delete(seg[1]!);
		return json({ ok: true });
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
	if (POST && path === "/__mock/manage-agent-approval") {
		const b = (await jsonBody(req).catch(() => ({}))) as {
			agent?: string;
			input?: Record<string, unknown>;
		};
		const a = rtTouch(
			b.agent
				? (agents.find((x) => x.id === b.agent || x.name === b.agent) ??
						FIX.auth)
				: FIX.auth,
		);
		const now = Date.now();
		a.status = "needs-you";
		a.needs = "approval";
		a.statusSince = now;
		const approval: Approval = {
			requestId: `apr_m1_${now.toString(36)}`,
			agentId: a.id,
			machine: a.machine,
			tool: "pulsar.manage_agent",
			input: b.input ?? {
				action: "fork",
				target: `agent:${FIX.codex.name}`,
				harness: "codex",
				worktree: true,
				copyEnv: true,
				prompt: "Verify edge cases on a fresh branch",
			},
			inputHash: `sha256:m1${now.toString(16)}`,
			cwd: a.project ? `~/Projects/${a.project}` : "~/Projects/apparish",
			branch: a.branch,
			createdAt: now,
			expiresAt: now + 10 * 60_000,
			state: "pending",
			sessionRules: [],
		};
		a.approval = approval;
		for (const st of streams.values()) if (st.push) refresh(st);
		return json({ ok: true, agentId: a.id, requestId: approval.requestId });
	}
	if (POST && seg[0] === "agents" && seg[2] === "stop" && seg.length === 3) {
		if (!has("stop"))
			throw new ApiError(
				501,
				"not_implemented",
				"stopping agents is not available yet",
			);
		requireSession(req);
		const a = agentOr404(seg[1]!);
		const running = a.status === "busy" || a.status === "needs-you";
		if (running && !a.fixed) {
			a.status = "idle";
			a.statusSince = Date.now();
		}
		const r: StopResult = {
			agentId: a.id,
			result: running ? "interrupted" : "not-running",
			via: "mock",
		};
		return json(r);
	}
	// Mock only: change server state and push it to every stream at once
	// (not on the 700 ms tick), for the realtime end-to-end tests.
	if (POST && path === "/__mock/realtime")
		return json(realtime(await jsonBody(req)));
	if (POST && path === "/__mock/file-edit") {
		const b = (await jsonBody(req)) as {
			agent?: string;
			path?: string;
			content?: string;
		};
		if (!b?.agent || !b?.path || typeof b.content !== "string")
			throw badRequest("agent, path, content required");
		fileEdits.set(`${b.agent}\0${b.path}`, b.content);
		return json({ ok: true, hash: sha256(b.content) });
	}
	// Mock only: forget every passkey and passkey session (test isolation).
	// Mock only: a passkey session without WebAuthn, for WebKit tests (no
	// virtual authenticator there); the test hands the token to the app.
	if (POST && path === "/__mock/session")
		return json(userSessions.issue(LOGIN, "e2e", deviceOf(req)));
	if (POST && path === "/__mock/reset-passkeys") {
		for (const k of passkeys.list()) passkeys.remove(k.id);
		for (const s of userSessions.list(LOGIN)) userSessions.revoke(LOGIN, s.id);
		sessionMeta.clear();
		return json({ ok: true });
	}
	// Mock only: serve the app from another folder (a staged deploy) and/or
	// hold every HTML response (a slow network), for the service worker tests.
	// `webBuild` overrides the build /hello reports: "none" for an older
	// daemon (no build id), omitted for the served index.html's own.
	// `previous`: older builds' folders, whose app files the daemon still
	// serves (src/transport/static.ts).
	if (POST && path === "/__mock/static") {
		const body = (await jsonBody(req)) as {
			root?: string;
			htmlDelayMs?: number;
			webBuild?: string;
			previous?: string[];
		};
		web.root = body.root ? resolve(body.root) : STATIC;
		web.previous = (body.previous ?? []).map((p) => resolve(p));
		web.htmlDelayMs = body.htmlDelayMs ?? 0;
		web.build = body.webBuild ?? null;
		return json({ ok: true });
	}
	// Mock only: a daemon restart as the app sees it: every event stream
	// ends, and the next one comes from a new boot.
	if (POST && path === "/__mock/restart") {
		BOOT_ID = `b${Date.now().toString(36)}${(++seq).toString(36)}`;
		for (const s of [...streams.values()]) s.close?.();
		streams.clear();
		return json({ ok: true });
	}
	if (seg[0] === "push") {
		if (GET && seg[1] === "key") return json({ publicKey: vapid.publicKey });
		if (POST && (seg[1] === "subscribe" || seg[1] === "unsubscribe")) {
			// Like the daemon: notifications on or off take a passkey session.
			requireSession(req);
			const b = (await jsonBody(req)) as { endpoint?: string };
			if (seg[1] === "subscribe" && b.endpoint)
				pushPrefs.set(b.endpoint, pushPrefs.get(b.endpoint) ?? {});
			return json({ ok: true });
		}
		// The agent a finish/fail push was about (its payload has only a token).
		if (GET && seg[1] === "turns" && seg[2]) {
			const agentId = turnRefs.get(seg[2]);
			if (!agentId) throw notFound("that notification is too old");
			return json({ agentId });
		}
		// This browser's finish/fail settings, kept with its subscription.
		if (POST && seg[1] === "settings") {
			const b = (await jsonBody(req)) as {
				endpoint?: string;
				turns?: "off" | "errors" | "notify" | "sound" | "both";
				inApp?: boolean;
				previews?: boolean;
				commandApprovals?: boolean;
			};
			if (typeof b.endpoint !== "string") throw badRequest("endpoint");
			const held = pushPrefs.get(b.endpoint);
			if (held) {
				if (b.turns) held.turns = b.turns;
				if (typeof b.inApp === "boolean") held.inApp = b.inApp;
				if (typeof b.previews === "boolean") held.previews = b.previews;
				if (typeof b.commandApprovals === "boolean")
					held.commandApprovals = b.commandApprovals;
			}
			return json({
				subscribed: !!held,
				chosen: held?.turns !== undefined,
				turns: held?.turns ?? b.turns ?? "errors",
				inApp: held?.inApp ?? b.inApp ?? true,
				previews: held?.previews ?? b.previews ?? true,
				commandApprovals: held?.commandApprovals ?? b.commandApprovals ?? false,
			});
		}
	}
	if (seg[0] === "approvals" || seg[0] === "passkeys") {
		if (!has("approvals"))
			throw new ApiError(
				501,
				"not_implemented",
				"approvals are not available yet",
			);
		try {
			return await approvalRoute(req, url, seg, POST);
		} catch (e) {
			if (e instanceof RpcError)
				throw new ApiError(
					RPC_STATUS[e.code] ?? 400,
					e.code,
					e.message,
					(e.data as Record<string, unknown>) ?? {},
				);
			throw e;
		}
	}
	if (GET && path === "/facets") {
		const facet = enumParam(q, "facet", FACET_KEYS);
		return json(
			facets(q.get("selector"), facet, q.get("q"), intParam(q, "top", 8, 100)),
		);
	}
	if (GET && path === "/search") return json(search(q.get("q") ?? ""));
	if (GET && path === "/sessions/saved") return json({ items: [] });
	if (GET && path === "/search/messages") {
		const text = q.get("q") ?? "";
		if (text.length > 200)
			throw new ApiError(400, "bad_request", "q: too long");
		if (q.get("saved") === "1") return json({ q: text, hits: [], agents: [] });
		const one = q.get("agent");
		if (one) {
			// Scoped searches run on the parent or child session’s home machine.
			const a = agentOr404(subagentById(one)?.parentId ?? one);
			const link = machineByName.get(a.machineId)?.link;
			if (link === "asleep" || link === "daemon-down")
				throw new ApiError(504, "unreachable", `${a.machine} is unreachable`, {
					machine: a.machine,
				});
		}
		return json(
			searchMessages(text, agents, {
				row,
				...(one ? { agent: one } : {}),
				unreachable: (a) => {
					const link = machineByName.get(a.machineId)?.link;
					return link === "asleep" || link === "daemon-down";
				},
			}),
		);
	}
	if (POST && path === "/send") {
		const input = subagentSend(parseSend(await jsonBody(req)));
		return json(doSend({ ...input, proven: sessionOf(req) !== null }));
	}
	if (GET && seg[0] === "messages" && seg[2] === "receipts") {
		const s = sent.get(seg[1]!);
		if (!s) throw notFound(`no message ${seg[1]}`);
		return json(
			receiptsOf(s, {
				state: enumParam(q, "state", RECEIPT_STATES),
				cursor: q.get("cursor"),
				limit: intParam(q, "limit", 100, 500),
			}),
		);
	}
	if (req.method === "PUT" && seg[0] === "subscriptions" && seg[1]) {
		const sub = parseSubscription(await jsonBody(req));
		const s = streams.get(seg[1]);
		if (!s) {
			if (q.get("ifOpen") === "1") return json({ ok: false });
			throw notFound("no such stream; open /events again");
		}
		setSubscription(s, sub);
		return json({ ok: true });
	}
	if (GET && path === "/qr")
		return new Response("<svg xmlns='http://www.w3.org/2000/svg'/>", {
			headers: { "Content-Type": "image/svg+xml; charset=utf-8" },
		});
	if (POST && path === "/__mock/rooms/reset") {
		seedMockRooms();
		return json({ ok: true });
	}
	if (POST && path === "/__mock/flightdeck/reset") {
		seedMockFlightDeck();
		return json({ ok: true });
	}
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
		if (GET) return json({ rules: mockGuardrails });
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
			mockGuardrails = rules;
			return json({ rules: mockGuardrails });
		}
	}
	if (seg[0] === "rooms") {
		if (GET && seg.length === 1) {
			const includeArchived = q.get("archived") === "1";
			const items = [...mockRooms.values()]
				.filter((r) => includeArchived || !r.archived)
				.sort((a, b) => b.updatedAt - a.updatedAt)
				.map(summarizeMockRoom);
			return json({ items });
		}
		if (POST && seg.length === 1) {
			const b = (await jsonBody(req)) as {
				slug?: string;
				title?: string;
				goal?: string | null;
				kind?: RoomKind;
				members?: string[];
			};
			if (!b.slug) throw badRequest("slug: required");
			const slug = normalizeMockSlug(b.slug);
			const now = Date.now();
			const existing = mockRooms.get(slug);
			const created = !existing;
			const room: MockRoom = existing ?? {
				slug,
				title: b.title?.trim() || defaultMockRoomTitle(slug),
				goal: b.goal ?? null,
				kind: b.kind ?? "room",
				createdBy: "operator",
				createdByName: "you",
				archived: false,
				createdAt: now,
				updatedAt: now,
				members: new Map([
					[
						"operator",
						{
							roomSlug: slug,
							memberId: "operator",
							memberName: "you",
							role: "operator",
							joinedAt: now,
							lastReadSeq: 0,
						},
					],
				]),
				messages: [],
				seq: 0,
			};
			if (b.title !== undefined) room.title = b.title.trim() || room.title;
			if (b.goal !== undefined) room.goal = b.goal;
			if (b.kind !== undefined) room.kind = b.kind;
			for (const spec of b.members ?? []) {
				for (const a of resolveMockRoomAgents(spec)) {
					if (!room.members.has(a.id)) {
						room.members.set(a.id, {
							roomSlug: slug,
							memberId: a.id,
							memberName: a.name,
							role: "member",
							joinedAt: now,
							lastReadSeq: 0,
						});
					}
				}
			}
			room.updatedAt = now;
			mockRooms.set(slug, room);
			const summary = summarizeMockRoom(room);
			broadcastRoom({ slug, action: created ? "created" : "updated" });
			return json({ room: summary });
		}
		if (POST && seg.length === 2 && seg[1] === "committee") {
			const b = (await jsonBody(req)) as {
				topic?: string;
				slug?: string;
				title?: string;
				agentIds?: string[];
			};
			const topic = b.topic?.trim();
			if (!topic) throw badRequest("Committee topic is required.");
			const chosen: MockAgent[] = [];
			const seen = new Set<string>();
			if (b.agentIds?.length) {
				for (const spec of b.agentIds) {
					for (const a of resolveMockRoomAgents(spec)) {
						if (!seen.has(a.id)) {
							seen.add(a.id);
							chosen.push(a);
						}
					}
				}
			} else {
				const live = [
					FIX.auth,
					FIX.codex,
					FIX.omp,
					...agents.filter((a) => !a.softArchived && a.status !== "offline"),
				];
				const harnesses = new Set<string>();
				for (const a of live) {
					if (!harnesses.has(a.harness) && !seen.has(a.id)) {
						harnesses.add(a.harness);
						seen.add(a.id);
						chosen.push(a);
						if (chosen.length >= 3) break;
					}
				}
			}
			const now = Date.now();
			const slug = b.slug
				? normalizeMockSlug(b.slug)
				: `committee-${normalizeMockSlug(topic.slice(0, 28))}-${(now % 10000).toString(16)}`;
			const title = b.title?.trim() || `Committee: ${topic.slice(0, 64)}`;
			const room: MockRoom = {
				slug,
				title,
				goal: topic,
				kind: "committee",
				createdBy: "operator",
				createdByName: "you",
				archived: false,
				createdAt: now,
				updatedAt: now,
				members: new Map([
					[
						"operator",
						{
							roomSlug: slug,
							memberId: "operator",
							memberName: "you",
							role: "operator",
							joinedAt: now,
							lastReadSeq: 0,
						},
					],
					...chosen.map((a): [string, RoomMemberInfo] => [
						a.id,
						{
							roomSlug: slug,
							memberId: a.id,
							memberName: a.name,
							role: "member",
							joinedAt: now,
							lastReadSeq: 0,
						},
					]),
				]),
				messages: [],
				seq: 1,
			};
			mockRoomMsgSeq += 1;
			const panel = chosen.map((a) => `@${a.name} (${a.harness})`).join(", ");
			const opening = `@all Committee debate started.\nTopic: ${topic}\nPanel: ${panel}\n\nRules: Read-only analysis only (do not edit files).`;
			const roomMessage: RoomMessageInfo = {
				id: `rm_${mockRoomMsgSeq}`,
				roomSlug: slug,
				seq: 1,
				fromId: "operator",
				fromName: "you",
				fromHarness: null,
				fromKind: "operator",
				body: opening,
				mentions: extractMockMentions(opening),
				replyTo: null,
				pinned: true,
				createdAt: now,
			};
			room.messages.push(roomMessage);
			mockRooms.set(slug, room);
			broadcastRoom({
				slug,
				action: "created",
				message: roomMessage,
				seq: 1,
			});
			return json({
				room: summarizeMockRoom(room),
				roomMessage,
				receipts: [] as Receipt[],
			});
		}
		if (POST && seg.length === 2 && seg[1] === "advisor") {
			const b = (await jsonBody(req)) as {
				question?: string;
				targetAgentId?: string;
				advisorId?: string;
				slug?: string;
				title?: string;
			};
			const question = b.question?.trim();
			if (!question) throw badRequest("Advisor question is required.");
			const target = b.targetAgentId
				? (resolveMockRoomAgents(b.targetAgentId)[0] ?? null)
				: null;
			let advisor = b.advisorId
				? (resolveMockRoomAgents(b.advisorId)[0] ?? null)
				: null;
			if (!advisor) {
				const candidates = [
					FIX.codex,
					FIX.auth,
					FIX.omp,
					...agents.filter((a) => !a.softArchived && a.status !== "offline"),
				].filter((a) => a.id !== target?.id);
				advisor =
					candidates.find((a) => !target || a.harness !== target.harness) ??
					candidates[0] ??
					FIX.codex;
			}
			const now = Date.now();
			const slug = b.slug
				? normalizeMockSlug(b.slug)
				: `advisor-${normalizeMockSlug(question.slice(0, 28))}-${(now % 10000).toString(16)}`;
			const title = b.title?.trim() || `Advisor: ${question.slice(0, 64)}`;
			const members = new Map<string, RoomMemberInfo>([
				[
					"operator",
					{
						roomSlug: slug,
						memberId: "operator",
						memberName: "you",
						role: "operator",
						joinedAt: now,
						lastReadSeq: 0,
					},
				],
				[
					advisor.id,
					{
						roomSlug: slug,
						memberId: advisor.id,
						memberName: advisor.name,
						role: "verifier",
						joinedAt: now,
						lastReadSeq: 0,
					},
				],
			]);
			if (target && target.id !== advisor.id) {
				members.set(target.id, {
					roomSlug: slug,
					memberId: target.id,
					memberName: target.name,
					role: "member",
					joinedAt: now,
					lastReadSeq: 0,
				});
			}
			mockRoomMsgSeq += 1;
			const targetLine = target
				? `\nSubject session: agent:${target.name} (${target.harness}).`
				: "";
			const body = `@${advisor.name} Read-only second opinion requested.\nQuestion: ${question}${targetLine}\n\nProvide a concise critique, edge cases, and recommendation in room:${slug}. Do not modify files.`;
			const roomMessage: RoomMessageInfo = {
				id: `rm_${mockRoomMsgSeq}`,
				roomSlug: slug,
				seq: 1,
				fromId: "operator",
				fromName: "you",
				fromHarness: null,
				fromKind: "operator",
				body,
				mentions: extractMockMentions(body),
				replyTo: null,
				pinned: true,
				createdAt: now,
			};
			const room: MockRoom = {
				slug,
				title,
				goal: question,
				kind: "committee",
				createdBy: "operator",
				createdByName: "you",
				archived: false,
				createdAt: now,
				updatedAt: now,
				members,
				messages: [roomMessage],
				seq: 1,
			};
			mockRooms.set(slug, room);
			broadcastRoom({
				slug,
				action: "created",
				message: roomMessage,
				seq: 1,
			});
			return json({
				room: summarizeMockRoom(room),
				roomMessage,
				receipts: [] as Receipt[],
			});
		}
		const rawSlug = seg[1];
		if (!rawSlug) throw notFound("room slug required");
		const slug = normalizeMockSlug(rawSlug);
		if (GET && seg.length === 2) {
			const room = mockRooms.get(slug);
			if (!room) throw notFound(`No room "room:${slug}".`);
			const sinceSeq = q.get("sinceSeq") ? Number(q.get("sinceSeq")) : 0;
			const limit = intParam(q, "limit", 100, 500);
			const msgs = room.messages.filter((m) => m.seq > sinceSeq).slice(-limit);
			const detail: RoomDetail = {
				room: summarizeMockRoom(room),
				messages: msgs,
				pinned: room.messages.filter((m) => m.pinned),
			};
			return json(detail);
		}
		if (POST && seg.length === 3 && seg[2] === "messages") {
			const b = (await jsonBody(req)) as {
				body?: string;
				title?: string;
				goal?: string | null;
				kind?: RoomKind;
				members?: string[];
				priority?: Priority;
				pinned?: boolean;
				replyTo?: string | null;
			};
			const body = b.body?.trim();
			if (!body) throw badRequest("body: required");
			const now = Date.now();
			let room = mockRooms.get(slug);
			if (!room) {
				room = {
					slug,
					title: b.title?.trim() || defaultMockRoomTitle(slug),
					goal: b.goal ?? null,
					kind: b.kind ?? "room",
					createdBy: "operator",
					createdByName: "you",
					archived: false,
					createdAt: now,
					updatedAt: now,
					members: new Map([
						[
							"operator",
							{
								roomSlug: slug,
								memberId: "operator",
								memberName: "you",
								role: "operator",
								joinedAt: now,
								lastReadSeq: 0,
							},
						],
					]),
					messages: [],
					seq: 0,
				};
				mockRooms.set(slug, room);
			}
			room.seq += 1;
			mockRoomMsgSeq += 1;
			const roomMessage: RoomMessageInfo = {
				id: `rm_${mockRoomMsgSeq}`,
				roomSlug: slug,
				seq: room.seq,
				fromId: "operator",
				fromName: "you",
				fromHarness: null,
				fromKind: "operator",
				body,
				mentions: extractMockMentions(body),
				replyTo: b.replyTo ?? null,
				pinned: Boolean(b.pinned),
				createdAt: now,
			};
			room.messages.push(roomMessage);
			room.updatedAt = now;
			const message: Message = {
				id: `m_${mockRoomMsgSeq}`,
				threadId: `room:${slug}`,
				fromId: "operator",
				fromName: "you",
				to: `room:${slug}`,
				body,
				priority: b.priority ?? "normal",
				replyTo: b.replyTo ?? null,
				expectReply: false,
				createdAt: now,
			};
			broadcastRoom({
				slug,
				action: "message",
				message: roomMessage,
				seq: room.seq,
			});
			return json({ message, roomMessage, receipts: [] as Receipt[] });
		}
		if (POST && seg.length === 3 && seg[2] === "members") {
			const room = mockRooms.get(slug);
			if (!room) throw notFound(`No room "room:${slug}".`);
			const b = (await jsonBody(req)) as {
				member?: string;
				role?: RoomRole;
			};
			if (!b.member?.trim()) throw badRequest("member: required");
			const found = resolveMockRoomAgents(b.member);
			if (found.length === 0) throw notFound(`No agent matched "${b.member}".`);
			const now = Date.now();
			for (const a of found) {
				room.members.set(a.id, {
					roomSlug: slug,
					memberId: a.id,
					memberName: a.name,
					role: b.role ?? "member",
					joinedAt: now,
					lastReadSeq: 0,
				});
			}
			room.updatedAt = now;
			broadcastRoom({ slug, action: "member" });
			return json({ room: summarizeMockRoom(room) });
		}
		if (req.method === "DELETE" && seg.length === 4 && seg[2] === "members") {
			const room = mockRooms.get(slug);
			if (!room) throw notFound(`No room "room:${slug}".`);
			const memberId = seg[3]!;
			room.members.delete(memberId);
			room.updatedAt = Date.now();
			broadcastRoom({ slug, action: "member" });
			return json({ room: summarizeMockRoom(room) });
		}
		if (POST && seg.length === 5 && seg[2] === "messages" && seg[4] === "pin") {
			const room = mockRooms.get(slug);
			if (!room) throw notFound(`No room "room:${slug}".`);
			const msgId = seg[3]!;
			const msg = room.messages.find((m) => m.id === msgId);
			if (!msg) throw notFound(`No message "${msgId}".`);
			const b = (await jsonBody(req).catch(() => ({}))) as {
				pinned?: boolean;
			};
			msg.pinned = b.pinned !== undefined ? Boolean(b.pinned) : !msg.pinned;
			room.updatedAt = Date.now();
			broadcastRoom({ slug, action: "updated", message: msg, seq: msg.seq });
			return json({ roomMessage: msg });
		}
		if (POST && seg.length === 3 && seg[2] === "archive") {
			const room = mockRooms.get(slug);
			if (!room) throw notFound(`No room "room:${slug}".`);
			const b = (await jsonBody(req).catch(() => ({}))) as {
				archived?: boolean;
			};
			room.archived = b.archived !== undefined ? Boolean(b.archived) : true;
			room.updatedAt = Date.now();
			broadcastRoom({ slug, action: "archived" });
			return json({ room: summarizeMockRoom(room) });
		}
	}
	if (GET && path === "/events") return openStream(req);
	throw notFound("no such endpoint");
}

async function api(req: Request, url: URL): Promise<Response> {
	let res: Response;
	try {
		res = await route(req, url);
	} catch (err) {
		res =
			err instanceof ApiError
				? apiError(err)
				: json(
						{ error: { code: "internal", message: (err as Error).message } },
						500,
					);
	}
	if (!res.headers.has("Cache-Control") || res.status !== 200)
		res.headers.set("Cache-Control", "no-store");
	return res;
}

/**
 * The built app with the daemon's static rules (src/transport/static.ts).
 * The root and an HTML delay can change at runtime (`/__mock/static`) so the
 * e2e tests can stage a deploy and a slow network for the service worker.
 */
const web = {
	root: STATIC,
	htmlDelayMs: 0,
	/** /hello's `webBuild` override; null: the served index.html's own. */
	build: null as string | null,
	previous: [] as string[],
};
/** The build id /hello reports (src/transport/http.ts `webBuild`). */
function servedBuild(): string | undefined {
	if (web.build) return web.build === "none" ? undefined : web.build;
	try {
		const html = readFileSync(join(web.root, "index.html"), "utf8");
		return /<meta name="pulsar-build" content="([0-9a-f]+)">/.exec(html)?.[1];
	} catch {
		return undefined;
	}
}
async function staticFile(req: Request, url: URL): Promise<Response> {
	const r = await serveStatic(
		web.root,
		url.pathname,
		{
			acceptEncoding: req.headers.get("accept-encoding") ?? undefined,
			ifNoneMatch: req.headers.get("if-none-match") ?? undefined,
		},
		web.previous,
	);
	if (r.status === 404 && !existsSync(join(web.root, "index.html")))
		return new Response("dist/web is missing: run `bun run build:web`", {
			status: 500,
		});
	if (web.htmlDelayMs && r.headers["Content-Type"]?.startsWith("text/html"))
		await new Promise((ok) => setTimeout(ok, web.htmlDelayMs));
	return new Response(r.body, { status: r.status, headers: r.headers });
}

// Message search parses every mock transcript once, before the first request.
warmSearch(agents);
const server = Bun.serve({
	port: PORT,
	hostname: "127.0.0.1",
	idleTimeout: 0,
	async fetch(req) {
		const url = new URL(req.url);
		const res =
			url.pathname.startsWith("/api/v1/") || url.pathname === "/api/v1"
				? await api(req, url)
				: await staticFile(req, url);
		const csp = res.headers.get("Content-Security-Policy");
		for (const [k, v] of Object.entries(SECURITY_HEADERS)) {
			if (k === "Content-Security-Policy" && csp?.startsWith("sandbox"))
				continue;
			if (k === "X-Frame-Options" && csp?.startsWith("sandbox allow-scripts")) {
				res.headers.set(k, "SAMEORIGIN");
				continue;
			}
			res.headers.set(k, v);
		}
		return res;
	},
});

console.log(
	`pulsar mock: http://${server.hostname}:${server.port} (${machines.length} machines, ${agents.length} agents; features ${FEATURES.join(",")})`,
);

// Started by an e2e worker (web/e2e/infra.ts): stdin is a pipe from it, and
// it closes when the worker ends, even if the worker was killed.
if (process.env.PULSAR_E2E_PIPE === "1") {
	process.stdin.on("close", () => process.exit(0));
	process.stdin.on("end", () => process.exit(0));
	process.stdin.resume();
}
