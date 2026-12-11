import { createHash } from "node:crypto";
import { existsSync } from "node:fs";
import { join } from "node:path";
import { canonicalJson } from "../../src/canonical.ts";
import { clientErrorNote } from "../../src/diagnostics/client-errors.ts";
import type {
	FileWriteResult,
	GitMergeResult,
	GitSuggestResult,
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
import { UserSessions } from "../../src/service/user-sessions.ts";
import { isAutoTag } from "../../src/tags.ts";
import { serveStatic } from "../../src/transport/static.ts";
import { validImageRefs } from "../../src/upload-images.ts";
import type {
	AgentRow,
	AgentSort,
	AgentsPage,
	Approval,
	ApprovalDecision,
	AttentionItem,
	AttentionList,
	DeliveredMessage,
	DryRun,
	Facet,
	FacetKey,
	FacetsResponse,
	Hello,
	InteractionAnswer,
	MachineCount,
	Message,
	Page,
	Priority,
	ReceiptRow,
	ReceiptState,
	ReceiptsPage,
	Rollup,
	SearchResponse,
	SecurityNotice,
	SendDone,
	StopResult,
	TreeGroup,
	TreeNode,
	TreeSort,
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
import { handleBackdoorRoutes } from "./backdoors.ts";
import { changeFile, changesSummary } from "./changes.ts";
import {
	mockCommands,
	mockModes,
	mockRun,
	mockSetMode,
	mockSetYolo,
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
	OMP_BLOCKS,
} from "./data.ts";
import { diagnosticsList, machineDiagnostics } from "./diagnostics.ts";
import { mockContent, mockImage, mockTree } from "./files.ts";
import { handleFlightDeckRoutes, mockHitl } from "./flightdeck.ts";
import {
	GitMockError,
	gitCommit,
	gitControl,
	gitCreatePr,
	gitPrDetails,
	gitPush,
	gitStatus,
} from "./git.ts";
import {
	ApiError,
	address,
	agentOr404,
	apiError,
	badRequest,
	CONFIRM_ABOVE,
	CSP,
	canStop,
	clientErrorState,
	conversationTitles,
	FEATURES,
	faultError,
	faultFor,
	faultsState,
	fileEdits,
	HARNESS_NAMES,
	has,
	holdFor,
	identityState,
	intParam,
	json,
	jsonBody,
	LOCAL,
	LOGIN,
	MAX_DRIFT,
	mockRead,
	notFound,
	PORT,
	rand,
	rtTouch,
	STEADY,
	sentByClientId,
	servedBuild,
	sha256,
	TOKEN_MS,
	transcriptHolds,
	turnRefs,
	WAKES,
	web,
} from "./http.ts";
import { CHART, SAMPLE_PDF, SCREENSHOT } from "./images.ts";
import { issueDetails } from "./issues.ts";
import { launchRoute } from "./launch.ts";
import {
	handleObservatoryRoutes,
	mockIntegrationsState,
} from "./observatory.ts";
import { prReview, prReviewAct, prReviewFile } from "./prreview.ts";
import {
	enqueue,
	QueueMockError,
	queueAct,
	queueList,
	stateForWake,
} from "./queue.ts";
import { handleRoomsRoutes, setRoomsRowHelper } from "./rooms.ts";
import { searchMessages, warmSearch } from "./search.ts";
import {
	broadcastAttention,
	codexPlans,
	frame,
	openStream,
	parseSubscription,
	refresh,
	setSseDeps,
	setSubscription,
	streams,
	write,
} from "./sse.ts";
import {
	forParentBody,
	subagentById,
	subagentCounts,
	subagentList,
	subagentTranscript,
} from "./subagents.ts";
import { handleTerminalRoutes } from "./terminals.ts";
import {
	appendLine,
	appendOperatorTurn,
	findImage,
	page as transcriptPage,
} from "./transcript.ts";
import {
	agentUsage,
	setLimitSettings,
	setPrice,
	usageLimits,
	usageReport,
} from "./usage.ts";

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
		if (faultsState.echoHold) {
			// Held until the test releases it: lands after the response, always.
			const h = holdFor(faultsState.echoHold);
			h.waiting++;
			void h.gate.then(() => {
				h.waiting--;
				echo();
			});
		} else setTimeout(echo, faultsState.echoMs);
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

setRoomsRowHelper(row);
setSseDeps({
	attention,
	treeNodes,
	childNodes,
	row,
	matching,
	wakeTotals,
	sortAgents,
	sent,
	receiptsOf: receiptsOf as never,
	advanceReceipts,
});

const backdoorDeps = {
	requireActing,
	deviceOf,
	passkeys,
	userSessions,
	sessionMeta,
	pushPrefs,
	pushApproval,
	sent,
};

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
	const PATCH = req.method === "PATCH";
	const DELETE = req.method === "DELETE";

	if (path.startsWith("/__mock/") || path === "/client-errors") {
		const mockEarly =
			path === "/__mock/identity" ||
			path === "/__mock/faults" ||
			path === "/__mock/release" ||
			path === "/__mock/transcript-frames" ||
			path === "/__mock/held";
		if (mockEarly) {
			const res = await handleBackdoorRoutes({
				req,
				path,
				q,
				GET,
				POST,
				deps: backdoorDeps,
			});
			if (res) return res;
		}
	}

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
		identityState.left > 0 &&
		!path.startsWith("/__mock/") &&
		(!identityState.eventsOnly || path === "/events")
	) {
		identityState.left--;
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

	const backdoorRes = await handleBackdoorRoutes({
		req,
		path,
		q,
		GET,
		POST,
		deps: backdoorDeps,
	});
	if (backdoorRes) return backdoorRes;

	const buildMockHello = () => {
		const rp = { rpId: url.hostname, origins: [url.origin] };
		const me = deviceOf(req);
		return {
			...hello(),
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
								source: mockIntegrationsState.value.llm.configured
									? "llm"
									: "heuristic",
								...(mockIntegrationsState.value.llm.configured
									? { model: mockIntegrationsState.value.llm.model }
									: {}),
								title: "Fix token refresh race with logout",
								body: "## Summary\n- Serialize token refresh with Mutex\n- Prevent stale session writes on logout",
							}
						: {
								source: mockIntegrationsState.value.llm.configured
									? "llm"
									: "heuristic",
								...(mockIntegrationsState.value.llm.configured
									? {
											model: mockIntegrationsState.value.llm.model,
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
		if (POST && seg[2] === "yolo") {
			const body = await jsonBody(req);
			if (!body || typeof body !== "object" || Array.isArray(body))
				throw badRequest("the body must be an object");
			const { enabled, assertion } = body as Record<string, unknown>;
			if (typeof enabled !== "boolean")
				throw badRequest("enabled must be a boolean");
			if (enabled)
				await requireActing(
					req,
					"agents.yolo",
					{ agent: raw },
					{ enabled },
					assertion,
				);
			return json(mockSetYolo(a!, enabled));
		}
	}
	if (GET && seg[0] === "agents" && seg[2] === "issue" && seg.length === 3) {
		const raw = seg[1]!;
		const a = agentOr404(
			raw.includes("/") ? raw.slice(raw.indexOf("/") + 1) : raw,
		);
		return json(issueDetails(a, raw));
	}
	// Mock only: how gh answers the issue card next.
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
	// Diagnostics: the pool at once, then each machine (web/mock/diagnostics.ts).
	if (GET && path === "/diagnostics") return json(diagnosticsList());
	if (GET && seg[0] === "diagnostics" && seg.length === 2) {
		const refresh = q.get("refresh");
		if (refresh !== null && refresh !== "0" && refresh !== "1")
			throw badRequest("refresh: 0 or 1");
		const note = clientErrorNote(clientErrorState.tracker.summary());
		const m = await machineDiagnostics(
			seg[1]!,
			note ? [{ group: "daemon", level: "note", ...note }] : [],
		);
		if (!m) throw notFound("no such machine in the pool");
		return json(m);
	}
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
	const obsRes = await handleObservatoryRoutes({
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
	});
	if (obsRes) return obsRes;

	const termRes = await handleTerminalRoutes({
		req,
		seg,
		GET,
		POST,
		DELETE,
		requireActing,
	});
	if (termRes) return termRes;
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
				state: enumParam(
					q,
					"state",
					Object.keys(RECEIPT_ORDER) as ReceiptState[],
				),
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
	const fdRes = await handleFlightDeckRoutes({
		req,
		path,
		seg,
		q,
		GET,
		POST,
		PUT,
		requireActing,
	});
	if (fdRes) return fdRes;

	const roomRes = await handleRoomsRoutes({ req, seg, q, GET, POST });
	if (roomRes) return roomRes;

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
