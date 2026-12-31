import { createHash } from "node:crypto";
import { existsSync } from "node:fs";
import { join } from "node:path";
import { Hono } from "hono";
import { canonicalJson } from "../../src/canonical.ts";
import { checkSentence, fixSentence } from "../../src/diagnostics/checks.ts";
import { clientErrorNote } from "../../src/diagnostics/client-errors.ts";
import {
	answerApproves,
	answerHash,
	answerLabel,
	cleanAnswer,
	needsDetail as interactionDetail,
} from "../../src/harnesses/interactions.ts";
import type * as Wire from "../../src/http/wire.ts";
import { defaultPolicy, type PushPolicy } from "../../src/push/policy.ts";
import { generateVapidKeys } from "../../src/push/webpush.ts";
import { RpcError } from "../../src/rpc.ts";
import {
	matches,
	parseSelector,
	type Selector,
	withoutKey,
} from "../../src/selector.ts";
import { actDigest } from "../../src/service/acting.ts";
import { fileWriteParams, looksSecret } from "../../src/service/files.ts";
import { stablePage } from "../../src/service/paging.ts";
import {
	type ApprovalBinding,
	proverLabel,
	proverMethod,
} from "../../src/service/passkeys.ts";
import { splitAddress } from "../../src/service/pool.ts";
import { isAutoTag } from "../../src/tags.ts";
import { serveStatic } from "../../src/transport/static.ts";
import { validImageRefs } from "../../src/upload-images.ts";
import type * as W from "../src/api/types.ts";
import {
	fileProgress,
	openUpload,
	putFile,
	searchFiles,
} from "./attachments.ts";
import { mountBackdoorRoutes, mountEarlyBackdoorRoutes } from "./backdoors.ts";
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
import { mockContent, mockRaw, mockTree } from "./files.ts";
import { mockHitl, mountFlightDeckRoutes } from "./flightdeck.ts";
import {
	GitMockError,
	gitCommit,
	gitControl,
	gitCreatePr,
	gitPrDetails,
	gitPush,
	gitStatus,
} from "./git.ts";
import { mountHostedRoutes } from "./hosted.ts";
import {
	ApiError,
	act,
	actTarget,
	address,
	agentOr404,
	apiError,
	badRequest,
	CONFIRM_ABOVE,
	CSP,
	canStop,
	clientErrorState,
	conversationTitles,
	deviceOf,
	enumParam,
	err,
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
	passkeys,
	rand,
	requireActing,
	requireSession,
	rpOf,
	rtTouch,
	STEADY,
	sentByClientId,
	servedBuild,
	sessionOf,
	sha256,
	TOKEN_MS,
	transcriptHolds,
	turnRefs,
	userSessions,
	WAKES,
	web,
} from "./http.ts";
import { CHART, SAMPLE_PDF, SCREENSHOT } from "./images.ts";
import { issueDetails } from "./issues.ts";
import { mountLaunchRoutes } from "./launch.ts";
import {
	mockIntegrationsState,
	mountObservatoryRoutes,
} from "./observatory.ts";
import { prReview, prReviewAct, prReviewFile } from "./prreview.ts";
import {
	enqueue,
	QueueMockError,
	queueAct,
	queueList,
	stateForWake,
} from "./queue.ts";
import { mountRoomsRoutes, setRoomsRowHelper } from "./rooms.ts";
import { searchMessages, warmSearch } from "./search.ts";
import {
	broadcastAttention,
	broadcastEvent,
	codexPlans,
	openStream,
	parseSubscription,
	refreshAllStreams,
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
import { mountTerminalRoutes } from "./terminals.ts";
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

function needsDetail(a: MockAgent): string | null {
	if (a.needs === "approval")
		return a.approval
			? interactionDetail(
					a.approval.kind ?? "permission",
					a.approval.tool,
					a.approval.prompt ?? null,
				)
			: null;
	return a.needs === "terminal"
		? "Waiting in the terminal: permission prompt"
		: (a.question ?? null);
}

const MOCK_CHECKLISTS: Record<string, W.AgentChecklistItem[]> = {
	"apparish-auth": [
		{ text: "Audit session token rotation", status: "done" },
		{ text: "Update refresh() error handling", status: "done" },
		{ text: "Clean and rebuild dist bundle", status: "active" },
		{ text: "Run auth integration tests", status: "todo" },
	],
	atlas: [
		{ text: "Capture flamegraph of invoice batch", status: "done" },
		{ text: "Index invoice_items.account_id", status: "active" },
		{ text: "Re-benchmark p99 query latency", status: "todo" },
	],
	pulsar: [
		{ text: "Add mobile glass wall tokens", status: "done" },
		{ text: "Port beacon emblem renderer", status: "done" },
		{ text: "Wire task checklists feed", status: "active" },
		{ text: "Verify light and dark contrast", status: "todo" },
		{ text: "Run mobile E2E suite", status: "todo" },
	],
};

function mockChecklistFor(a: MockAgent): W.AgentChecklistItem[] | undefined {
	if (a.name in MOCK_CHECKLISTS) return MOCK_CHECKLISTS[a.name];
	if (a.project && a.project in MOCK_CHECKLISTS && a.status !== "offline")
		return MOCK_CHECKLISTS[a.project];
	return undefined;
}

function mockTaskProgress(a: MockAgent): W.TaskProgress | undefined {
	const items = mockChecklistFor(a);
	if (!items?.length) return undefined;
	const total = items.filter((i) => i.status !== "cancelled").length;
	const done = items.filter((i) => i.status === "done").length;
	return total > 0 ? { done, total } : undefined;
}

function row(a: MockAgent): W.AgentRow {
	const needs = a.status === "needs-you";
	const pid = a.id.startsWith("pi:pid:") ? Number(a.id.slice(7)) : null;
	const subs = subagentCounts(a.id);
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
		pid: a.approval?.readOnly ? 12345 : pid,
		...(a.approval?.readOnly && { tmux: "%1" }),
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
		...(a.sharedRevision ? { sharedRevision: a.sharedRevision } : {}),
		...(subs ? { subagents: subs } : {}),
		...(mockTaskProgress(a) ? { taskProgress: mockTaskProgress(a) } : {}),
	};
}

const filterSelector = (filter: string | null | undefined) => {
	const f = filter?.trim() ?? "";
	return !f ? "*" : /[=~#*\s,]/.test(f) ? f : `~${f}`;
};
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

const emptyRollup = (): W.Rollup => ({
	agents: 0,
	needsYou: 0,
	busy: 0,
	idle: 0,
	offline: 0,
	lastActive: null,
});
function rollup(list: MockAgent[]): W.Rollup {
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
function sortAgents(list: MockAgent[], sort: W.AgentSort = "attention") {
	const byName = (a: MockAgent, b: MockAgent) =>
		a.name.localeCompare(b.name) || address(a).localeCompare(address(b));
	return [...list].sort((a, b) => {
		if (sort === "name") return byName(a, b);
		if (sort === "recent") return b.lastActive - a.lastActive || byName(a, b);
		if (sort === "busy")
			return (
				Number(b.status === "busy") - Number(a.status === "busy") ||
				byName(a, b)
			);
		return (
			STATE_RANK[a.status] - STATE_RANK[b.status] ||
			b.lastActive - a.lastActive ||
			byName(a, b)
		);
	});
}

function wakeTotals(list: { wake: W.Wake }[]): Record<W.Wake, number> {
	const t = Object.fromEntries(WAKES.map((w) => [w, 0])) as Record<
		W.Wake,
		number
	>;
	for (const a of list) t[a.wake]++;
	return t;
}

const nodeKey = (n: { id: string }) => n.id;
const encodeCursor = (offset: number) =>
	Buffer.from(`o${offset}`).toString("base64url");
function decodeCursor(cursor: string | null | undefined): number {
	if (!cursor) return 0;
	const n = /^o(\d{1,9})$/.exec(
		Buffer.from(cursor, "base64url").toString(),
	)?.[1];
	if (n === undefined) throw badRequest("bad cursor");
	return Number(n);
}
function page<T>(
	all: T[],
	cursor: string | null | undefined,
	limit: number,
): W.Page<T> {
	const offset = decodeCursor(cursor);
	const items = all.slice(offset, offset + limit);
	const next = offset + items.length;
	return {
		items,
		total: all.length,
		nextCursor: next < all.length ? encodeCursor(next) : null,
	};
}

const TREE_SORTS = ["needs", "busy", "recent", "name"] as const;
const AGENT_SORTS = ["attention", "recent", "name", "busy"] as const;
const AGENT_SORT: Record<W.TreeSort, W.AgentSort> = {
	needs: "attention",
	busy: "busy",
	recent: "recent",
	name: "name",
};
const enc = encodeURIComponent;
const machineNodeId = (m: string) => `m:${enc(m)}`;
const projectNodeId = (p: string | null) => `p:${enc(p ?? "")}`;
const term = (key: string, value: string) =>
	`${key}=${value.replace(/[\s,]+/g, "*")}`;
const idTerm = (list: MockAgent[]) =>
	list.length ? `id=${list.map((a) => a.id).join("|")}` : "id=";

function parseNodeId(id: string) {
	const out: { machineId?: string; project?: string } = {};
	for (const part of id.split("/")) {
		const m = /^([mp]):(.*)$/.exec(part);
		if (!m) throw badRequest(`bad node id ${id}`);
		try {
			const v = decodeURIComponent(m[2]!);
			if (m[1] === "m") out.machineId = v;
			else out.project = v;
		} catch {
			throw badRequest(`bad node id ${id}`);
		}
	}
	return out;
}

function machineNode(machineId: string, list: MockAgent[]): W.TreeNode {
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
): W.TreeNode {
	const selector =
		project === null
			? idTerm(list)
			: [within ? term("machine", within) : null, term("project", project)]
					.filter(Boolean)
					.join(" ");
	return {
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
		...(within
			? {
					elsewhere: new Set(
						agents
							.filter((a) => a.project === project && a.machineId !== within)
							.map((a) => a.machineId),
					).size,
				}
			: {}),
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
	nodes: W.TreeNode[],
	sort: W.TreeSort = "name",
	first: (a: W.TreeNode, b: W.TreeNode) => number = () => 0,
) {
	const r = (n: W.TreeNode) => n.rollup ?? emptyRollup();
	const away = (n: W.TreeNode) =>
		n.kind === "machine" && r(n).agents > 0 && r(n).offline === r(n).agents
			? 1
			: 0;
	const by: Record<W.TreeSort, (a: W.TreeNode, b: W.TreeNode) => number> = {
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

const localFirst = (a: W.TreeNode, b: W.TreeNode) =>
	Number(b.machineId === LOCAL) - Number(a.machineId === LOCAL);
const noProjectLast = (a: W.TreeNode, b: W.TreeNode) =>
	Number(a.project === null) - Number(b.project === null);

function treeNodes(
	group: W.TreeGroup,
	filter?: string | null,
	sort?: W.TreeSort,
): W.TreeNode[] {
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
	if (!filter?.trim())
		for (const m of machines)
			if (!byMachine.has(m.id)) nodes.push(machineNode(m.id, []));
	return sortNodes(nodes, sort, localFirst);
}

function childNodes(
	nodeId: string,
	filter?: string | null,
	sort?: W.TreeSort,
): W.TreeNode[] {
	const { machineId, project } = parseNodeId(nodeId);
	const list = matching(filterSelector(filter)).filter(
		(a) =>
			!a.softArchived &&
			(machineId === undefined || a.machineId === machineId) &&
			(project === undefined || (a.project ?? "") === project),
	);
	if (machineId !== undefined && project !== undefined)
		return sortAgents(list, AGENT_SORT[sort ?? "needs"]).map((a) => ({
			id: `a:${enc(address(a))}`,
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
		}));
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
		[...groupBy(list, (a) => a.machineId)].map(([mid, l]) => ({
			...machineNode(mid, l),
			id: `${projectNodeId(project ?? null)}/${machineNodeId(mid)}`,
			selector: project
				? `${machineNode(mid, l).selector} ${term("project", project)}`
				: idTerm(l),
			project: project || null,
			childCount: l.length,
		})),
		sort,
	);
}

function hello(): W.Hello {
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

function attention(): W.AttentionList {
	const items: W.AttentionItem[] = agents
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

const FACET_KEYS: W.FacetKey[] = [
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
function facetValues(r: W.AgentRow, key: W.FacetKey): string[] {
	if (key === "machine") return r.machine ? [r.machine] : [];
	if (key === "pr" || key === "role")
		return r.tags
			.filter((t) => t.startsWith(`${key}:`))
			.map((t) => t.slice(key.length + 1));
	if (key === "tag")
		return r.tags.filter(
			(t) =>
				!isAutoTag(t) &&
				!t.startsWith("pr:") &&
				!t.startsWith("role:") &&
				!t.startsWith("needs:"),
		);
	const v = r[key];
	return v ? [v] : [];
}
function facetTerm(key: W.FacetKey, value: string) {
	if (key !== "tag") return `${key}=${value}`;
	const c = value.indexOf(":");
	return c > 0 ? `${value.slice(0, c)}=${value.slice(c + 1)}` : value;
}
function facets(
	selectorText: string | null | undefined,
	facet: W.FacetKey | undefined,
	needleRaw: string | null | undefined,
	top: number,
): W.FacetsResponse {
	const selector = parseSelector(selectorText ?? "*");
	const total = matching(selector).length;
	const needle = needleRaw?.toLowerCase() ?? "";
	const one = (key: W.FacetKey): W.Facet => {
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
	return facet
		? { total, facet, ...one(facet) }
		: {
				total,
				facets: Object.fromEntries(
					FACET_KEYS.map((k) => [k, one(k)]),
				) as Record<W.FacetKey, W.Facet>,
			};
}

function search(text: string, max = 5): W.SearchResponse {
	const needle = text.trim().toLowerCase();
	if (!needle) return { machines: [], projects: [], agents: [], tags: [] };
	const hit = (v: string | null | undefined) =>
		Boolean(v?.toLowerCase().includes(needle));
	return {
		machines: [...groupBy(agents, (a) => a.machineId)]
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

type Step = {
	at: number;
	state: W.ReceiptState;
	detail: string | null;
	reply?: string;
};
interface Sent {
	message: W.Message;
	receipts: Map<string, W.ReceiptRow>;
	replies: W.DeliveredMessage[];
	plan: Map<string, Step[]>;
}
const sent = new Map<string, Sent>();
const tokens = new Map<
	string,
	{ key: string; ids: Set<string>; expiresAt: number }
>();
const wakeOf = (a: MockAgent, priority: W.Priority): W.Wake =>
	a.wake === "wakes" && priority === "fyi" ? "inbox-only" : a.wake;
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
	priority: W.Priority;
	expectReply: boolean;
	dryRun: boolean;
	resolveToken?: string;
	viaParent?: boolean;
	clientId?: string;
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
	const priority = (o.priority ?? "normal") as W.Priority;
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

function subagentSend(input: SendInput): SendInput {
	const subId = input.ids?.find((id) => id.includes("/sub:"));
	if (!subId) return input;
	const sub = subagentById(subId);
	if (!sub) throw notFound(`no subagent ${subId}`);
	if (sub.messaging.mode === "direct") return input;
	if (!input.viaParent || input.ids!.length !== 1)
		throw err(409, "subagent_unreachable", sub.messaging.note, {
			parentId: sub.parentId,
			note: sub.messaging.note,
		});
	return {
		...input,
		ids: [sub.parentId],
		body: forParentBody(sub, input.body ?? ""),
	};
}

function subagentTarget(id: string): MockAgent | undefined {
	const sub = subagentById(id);
	const parent = sub && agentById.get(sub.parentId);
	return sub && parent && sub.messaging.mode === "direct"
		? { ...parent, id: sub.id, name: sub.name, status: "busy" }
		: undefined;
}

function dryRun(
	key: string,
	targets: MockAgent[],
	priority: W.Priority,
): W.DryRun {
	const rows = targets.map((a) => ({ ...row(a), wake: wakeOf(a, priority) }));
	const byMachine = new Map<string, W.MachineCount>();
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

function doSend(input: SendInput): W.DryRun | Wire.SendDone {
	if (input.clientId && !input.dryRun) {
		const held = sentByClientId.get(input.clientId);
		if (held) return held;
		const r = doSendOnce(input) as Wire.SendDone;
		sentByClientId.set(input.clientId, r);
		return r;
	}
	return doSendOnce(input);
}

function doSendOnce(input: SendInput): W.DryRun | Wire.SendDone {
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
	if (!targets.length)
		throw err(
			404,
			"no_recipients",
			ids ? "none of those agents is live" : `no live agent matches "${to}"`,
		);
	const conflict = (code: string, message: string) =>
		err(409, code, message, { ...dryRun(key, targets, priority) });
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
	} else if (targets.length > CONFIRM_ABOVE)
		throw conflict(
			"confirm",
			`a send to ${targets.length} agents needs a dry run first; confirm with its resolveToken`,
		);

	const now = Date.now();
	const id = `m_${now.toString(36)}${Math.floor(rand() * 0xffffffff).toString(16)}`;
	const message: W.Message = {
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
	const only = targets.length === 1 ? targets[0]! : null;
	const waits = only ? stateForWake(only.wake, priority) : null;
	if (only && waits)
		enqueue(only.id, {
			messageId: id,
			body: message.body,
			state: waits,
			priority,
		});
	if (only && wakeOf(only, priority) !== "queued") {
		const echo = () => {
			const e =
				input.proven === true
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

const RECEIPT_STATES = [
	"failed",
	"replied",
	"refused",
	"held",
	"queued",
	"sent",
	"delivered",
	"read",
	"acked",
	"done",
	"nacked",
	"expired",
	"dead",
	"withdrawn",
	"unknown",
] as const;
const RECEIPT_ORDER = Object.fromEntries(
	RECEIPT_STATES.map((s, i) => [s, i]),
) as Record<W.ReceiptState, number>;

function receiptsOf(
	s: Sent,
	q: { state?: W.ReceiptState; cursor?: string | null; limit?: number } = {},
): W.ReceiptsPage {
	const all = [...s.receipts.values()];
	const totals: W.ReceiptsPage["totals"] = {};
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
	for (const s of sent.values())
		for (const [agentId, steps] of s.plan)
			while (steps.length && steps[0]!.at <= now) {
				const st = steps.shift()!;
				const r = s.receipts.get(agentId)!;
				Object.assign(r, {
					state: st.state,
					detail: st.detail,
					via: st.state === "sent" ? "socket" : r.via,
					updatedAt: now,
				});
				if (st.reply) {
					r.reply = st.reply;
					const a = agentById.get(agentId)!;
					s.replies.push({
						id: `m_${now.toString(36)}${Math.floor(rand() * 0xffff).toString(16)}`,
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

const ERROR_STATUS: Record<string, number> = {
	bad_assertion: 403,
	bad_request: 400,
	conflict: 409,
	no_passkey: 409,
	forbidden: 403,
	not_found: 404,
	rate_limited: 429,
	decided: 409,
	gone: 410,
	too_large: 413,
	unreachable: 503,
};
const security = (kind: W.SecurityNotice["kind"], message: string) =>
	broadcastEvent("security", { kind, message, node: "studio", at: Date.now() });
const vapid = generateVapidKeys();
const pushPrefs = new Map<
	string,
	{
		policy?: PushPolicy;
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
const binding = (
	approval: W.Approval,
	decision: W.ApprovalDecision,
	note?: string,
	answer?: W.InteractionAnswer | null,
): ApprovalBinding => ({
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
});

function sessionSigner(
	req: Request,
	approval: W.Approval,
	decision: W.ApprovalDecision,
	body: { inputHash?: unknown; sessionRules?: unknown },
) {
	if (approval.requestId.includes("/"))
		throw err(
			403,
			"bad_assertion",
			"a prompt on another machine needs that machine's passkey signature",
		);
	if (!sessionOf(req))
		throw err(
			401,
			"session_required",
			"answering needs a passkey session or a passkey signature",
		);
	if (body.inputHash !== approval.inputHash)
		throw err(
			403,
			"bad_assertion",
			"the prompt's input differs from the card that was answered",
		);
	if (
		decision === "allow-session" &&
		canonicalJson(body.sessionRules ?? null) !==
			canonicalJson(approval.sessionRules ?? null)
	)
		throw err(
			403,
			"bad_assertion",
			"the rules differ from the ones the card listed",
		);
	return { method: "passkey session" };
}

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

const app = new Hono().basePath("/api/v1");
app.onError((e) => {
	if (e instanceof ApiError) return apiError(e);
	if (e instanceof GitMockError || e instanceof QueueMockError)
		return json(
			{
				error: { code: e.code, message: e.message },
				...(e instanceof QueueMockError && e.code !== "not_found"
					? { said: true }
					: {}),
			},
			e.status,
		);
	if (e instanceof RpcError)
		return apiError(
			err(
				ERROR_STATUS[e.code] ?? 400,
				e.code,
				e.message,
				(e.data as Record<string, unknown>) ?? {},
			),
		);
	return json({ error: { code: "internal", message: e.message } }, 500);
});
app.notFound(() => apiError(notFound("no such endpoint")));

app.use("*", async (c, next) => {
	const subPath = c.req.path.slice("/api/v1".length);
	const sameOrigin = c.req.header("sec-fetch-site") === "same-origin";
	const exempt =
		(c.req.method === "GET" &&
			(subPath === "/hello" ||
				(sameOrigin &&
					(subPath === "/events" ||
						subPath === "/qr" ||
						/^\/hitl\/[^/]+\/visual$/.test(subPath))))) ||
		(c.req.method === "POST" && sameOrigin && subPath === "/client-errors");
	if (c.req.header("x-pulsar") !== "1" && !exempt)
		throw err(403, "missing_header", "API calls need the X-Pulsar: 1 header");
	await next();
});
mountEarlyBackdoorRoutes(app);
app.use("*", async (c, next) => {
	const subPath = c.req.path.slice("/api/v1".length);
	const fault = subPath.startsWith("/__mock/")
		? null
		: faultFor(c.req.raw, subPath);
	if (fault) {
		if (fault.hold) {
			const h = holdFor(fault.hold);
			h.waiting++;
			await h.gate;
			h.waiting--;
		}
		if (fault.beforeMs) await Bun.sleep(fault.beforeMs);
		if (fault.fail) throw faultError(fault.fail);
	}
	if (
		identityState.left > 0 &&
		!subPath.startsWith("/__mock/") &&
		(!identityState.eventsOnly || subPath === "/events")
	) {
		identityState.left--;
		return c.json(
			{
				error: {
					code: "identity_unavailable",
					message: "the Tailscale identity lookup timed out; try again",
				},
			},
			503,
			{ "Retry-After": "1" },
		);
	}
	await next();
	if (fault?.afterMs) await Bun.sleep(fault.afterMs);
	if (fault?.failAfter) throw faultError(fault.failAfter);
});
mountBackdoorRoutes(app, { pushPrefs, sent });

const buildMockHello = (req: Request) => {
	const me = deviceOf(req);
	return {
		...hello(),
		...(process.env.PULSAR_E2E_TOKEN
			? { e2eToken: process.env.PULSAR_E2E_TOKEN, e2eDirty }
			: {}),
		you: { login: LOGIN, node: me.node, name: me.name },
		session: sessionOf(req),
		canSession: passkeys.has(LOGIN, rpOf(req)),
		persistSession: !me.pulsarNode,
		...(servedBuild() ? { webBuild: servedBuild() } : {}),
	};
};
const treePage = (c: Parameters<typeof intParam>[0]) => {
	const query = (k: string) =>
		c instanceof URLSearchParams ? c.get(k) : c.req.query(k);
	const group =
		enumParam(c, "group", ["machines", "projects"] as const) ?? "machines";
	const sort = enumParam(c, "sort", TREE_SORTS);
	return stablePage(
		treeNodes(group, query("filter"), sort),
		nodeKey,
		`tree:${group}:${query("filter") ?? ""}:${sort ?? ""}`,
		query("cursor"),
		intParam(c, "limit", 50, 500),
	);
};
const recentItems = (limit: number) => ({
	items: sortAgents(
		agents.filter((a) => a.status !== "offline" && !a.softArchived),
		"recent",
	)
		.slice(0, limit)
		.map(row),
});

app.get("/hello", (c) => c.json(buildMockHello(c.req.raw)));
app.get("/plugins", (c) => c.json({ rootUi: "web", items: [] }));
app.get("/bootstrap", (c) =>
	c.json({
		hello: buildMockHello(c.req.raw),
		tree: treePage(c),
		attention: attention(),
		recent: recentItems(10),
	}),
);
for (const ep of ["options", "verify"] as const) {
	app.post(`/session/${ep}`, async (c) => {
		const b = (await jsonBody(c.req.raw)) as {
			device?: string;
			requestId?: string;
			assertion?: unknown;
		};
		const me = deviceOf(c.req.raw);
		return c.json(
			ep === "options"
				? await userSessions.options(
						LOGIN,
						rpOf(c.req.raw),
						b.device,
						me.nodeId,
					)
				: await userSessions.verify(
						LOGIN,
						rpOf(c.req.raw),
						{ requestId: b.requestId, assertion: b.assertion },
						me,
					),
		);
	});
}
app.get("/sessions", (c) => c.json({ sessions: userSessions.list(LOGIN) }));
app.post("/sessions/:id/revoke", (c) => {
	if (!userSessions.revoke(LOGIN, c.req.param("id")))
		throw notFound("no such session");
	return c.json({ ok: true });
});
app.get("/tree", (c) => c.json(treePage(c)));
app.get("/tree/:id/children", (c) => {
	const sort = enumParam(c, "sort", TREE_SORTS);
	return c.json(
		stablePage(
			childNodes(c.req.param("id"), c.req.query("filter"), sort),
			nodeKey,
			`children:${c.req.param("id")}:${c.req.query("filter") ?? ""}:${sort ?? ""}`,
			c.req.query("cursor"),
			intParam(c, "limit", 100, 1000),
		),
	);
});
app.get("/catch-up", (c) =>
	c.json({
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
	}),
);
app.post("/catch-up/read", async (c) => {
	const { id, at } = (await c.req.json()) as { id: string; at: number };
	const prev = mockRead.get(id) ?? null;
	mockRead.set(id, Math.max(at, prev ?? 0));
	return c.json({ ok: true, prev, at });
});
app.post("/catch-up/unread", async (c) => {
	const { items } = (await c.req.json()) as {
		items: { id: string; at: number; prev: number | null }[];
	};
	let restored = 0;
	for (const { id, at, prev } of items) {
		if (mockRead.get(id) !== at || (prev !== null && prev >= at)) continue;
		if (prev === null) mockRead.delete(id);
		else mockRead.set(id, prev);
		restored++;
	}
	return c.json({ ok: true, restored });
});
app.get("/project-overlaps", (c) => c.json({ items: [], skipped: 0 }));
app.get("/attention", (c) => c.json(attention()));
app.get("/tasks", (c) => {
	const seen = new Set<string>();
	const items: W.AgentChecklistSummary[] = [];
	for (const a of sortAgents(
		agents.filter((x) => !x.softArchived && x.status !== "offline"),
		"attention",
	)) {
		const list = mockChecklistFor(a);
		if (!list?.length) continue;
		const key = a.name;
		if (seen.has(key) && items.length >= 4) continue;
		seen.add(key);
		const total = list.filter((i) => i.status !== "cancelled").length;
		const done = list.filter((i) => i.status === "done").length;
		if (!total) continue;
		items.push({
			agentId: a.id,
			agentName: a.name,
			harness: a.harness,
			project: a.project,
			machine: a.machine,
			state: a.status,
			done,
			total,
			items: list,
		});
		if (items.length >= 6) break;
	}
	return c.json({ items });
});
app.get("/recent", (c) => c.json(recentItems(intParam(c, "limit", 10, 50))));
app.get("/agents", (c) => {
	const sort = enumParam(c, "sort", AGENT_SORTS) ?? "attention";
	const archived =
		enumParam(c, "archived", ["exclude", "include", "only"] as const) ??
		"exclude";
	let filtered = matching(c.req.query("selector"), archived !== "exclude");
	if (archived === "exclude")
		filtered = filtered.filter((a) => !a.softArchived);
	else if (archived === "only")
		filtered = filtered.filter((a) => !!a.softArchived);
	const all = sortAgents(filtered, sort);
	const p = page(all, c.req.query("cursor"), intParam(c, "limit", 50, 500));
	return c.json({
		...p,
		items: p.items.map(row),
		machines: new Set(all.map((a) => a.machineId)).size,
		totals: wakeTotals(all),
	} satisfies W.AgentsPage);
});
mountLaunchRoutes(app, LOCAL);

app.get("/agents/:id/subagents", (c) => {
	const a = agentOr404(c.req.param("id"));
	return c.json(
		subagentList(a.id) ?? { agentId: a.id, items: [], total: 0, running: 0 },
	);
});
app.get("/subagents/:id", (c) => {
	const sub = subagentById(c.req.param("id"));
	if (!sub) throw notFound(`no subagent ${c.req.param("id")}`);
	return c.json(sub);
});
app.get("/agents/:id", (c) => {
	const a = agentOr404(c.req.param("id"));
	if (a.status === "offline") throw notFound(`no agent ${c.req.param("id")}`);
	return c.json(row(a));
});
app.get("/agents/:id/transcript/images/:imageId", (c) => {
	const a = agentOr404(c.req.param("id"));
	const imageId = c.req.param("imageId");
	const owner = findImage(a, imageId);
	if (!owner) throw notFound(`no image ${imageId}`);
	if (imageId.endsWith("#img9"))
		throw err(
			415,
			"unsupported_media",
			"only PNG, JPEG, GIF and WebP images are served",
		);
	if (imageId.includes("#doc"))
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
});
app.get("/agents/:id/transcript", (c) => {
	const id = c.req.param("id");
	if (id.includes("/sub:")) {
		const t = subagentTranscript(id);
		if (!t) throw notFound(`no agent ${id}`);
		return c.json(t);
	}
	const a = agentOr404(id);
	const held = transcriptHolds.get(a.id);
	if (held || !a.hasTranscript)
		return c.json({
			events: [],
			cursor: null,
			available: false,
			missing: held ?? "unsupported",
		});
	const link = machineByName.get(a.machineId)?.link;
	if (link === "asleep" || link === "daemon-down")
		throw err(504, "unreachable", `${a.machine} is unreachable`, {
			machine: a.machine,
		});
	const cursor = c.req.query("cursor") ?? null;
	if (cursor !== null && !/^\d+$/.test(cursor))
		throw err(400, "bad_cursor", "bad cursor");
	return c.json(transcriptPage(a, cursor));
});

const changesAgent = (id: string) => {
	const child = subagentById(id);
	const owner = agentOr404(child?.canReadChanges ? child.parentId : id);
	return child ? { ...owner, id, name: child.name } : owner;
};
const changesMode = (raw: string | undefined) => {
	const mode = raw ?? "worktree";
	if (mode !== "worktree" && mode !== "base")
		throw badRequest("mode: expected worktree or base");
	return mode;
};
app.get("/agents/:id/changes", (c) =>
	c.json(
		changesSummary(
			changesAgent(c.req.param("id")),
			changesMode(c.req.query("mode")),
		),
	),
);
app.get("/agents/:id/changes/file", (c) => {
	const path = c.req.query("path");
	if (!path) throw badRequest("path: required");
	const d = changeFile(
		changesAgent(c.req.param("id")),
		changesMode(c.req.query("mode")),
		path,
	);
	if (!d) throw notFound(`no change to ${path}`);
	return c.json(d);
});

const attachmentAgent = (id: string) => {
	const child = subagentById(id);
	if (child?.messaging.mode !== "direct" || child.state === "done")
		agentOr404(id);
	return id;
};
app.post("/agents/:id/attachments", async (c) => {
	const id = attachmentAgent(c.req.param("id"));
	const b = (await jsonBody(c.req.raw)) as {
		manifest?: unknown;
		assertion?: unknown;
	};
	await requireActing(
		c.req.raw,
		"attachments.upload",
		{ agent: id },
		b.manifest ?? null,
		b.assertion,
	);
	return c.json(openUpload(id, b.manifest));
});
app.get("/agents/:id/attachments/:uploadId/:index", (c) =>
	c.json(
		fileProgress(
			attachmentAgent(c.req.param("id")),
			c.req.param("uploadId"),
			Number(c.req.param("index")),
		),
	),
);
app.put("/agents/:id/attachments/:uploadId/:index", async (c) => {
	const offset = c.req.header("Upload-Offset");
	return c.json(
		putFile(
			attachmentAgent(c.req.param("id")),
			c.req.param("uploadId"),
			Number(c.req.param("index")),
			new Uint8Array(await c.req.arrayBuffer()),
			offset === undefined ? undefined : Number(offset),
		),
	);
});

app.get("/agents/:id/files", (c) => {
	const id = c.req.param("id");
	if (!subagentById(id)) agentOr404(id);
	return c.json({
		agent: id,
		available: true,
		items: searchFiles(c.req.query("q") ?? ""),
	});
});
app.get("/agents/:id/files/tree", (c) => {
	const id = c.req.param("id");
	if (!subagentById(id)?.cwd) agentOr404(id);
	return c.json(mockTree(id, c.req.query("path") ?? ""));
});
app.get("/agents/:id/files/content", (c) => {
	const id = c.req.param("id");
	if (!subagentById(id)?.cwd) agentOr404(id);
	const path = c.req.query("path");
	if (!path) throw badRequest("path: required");
	if (c.req.query("raw") === "1") {
		const download = c.req.query("download") === "1";
		const raw = mockRaw(path, download);
		if (!raw)
			throw err(415, "unsupported_media", "the file is not a media file");
		const safeName = (path.split("/").pop() ?? "file").replace(
			/["\\\r\n]/g,
			"_",
		);
		return new Response(raw.data as Uint8Array<ArrayBuffer>, {
			headers: {
				"Content-Type": raw.mediaType,
				"Content-Disposition": download
					? `attachment; filename="${safeName}"`
					: "inline",
				"Accept-Ranges": "bytes",
				"X-Content-Type-Options": "nosniff",
				"Content-Security-Policy": "sandbox; default-src 'none'",
			},
		});
	}
	const edited = fileEdits.get(`${id}\0${path}`);
	if (edited !== undefined && !looksSecret(path))
		return c.json({
			agent: id,
			path,
			available: true,
			kind: "text" as const,
			size: Buffer.byteLength(edited, "utf8"),
			repoPath: path,
			text: edited,
			hash: sha256(edited),
		});
	const base = mockContent(id, path, c.req.query("reveal") === "1");
	return c.json(
		base.available &&
			base.kind === "text" &&
			!base.truncated &&
			typeof base.text === "string"
			? { ...base, hash: sha256(base.text) }
			: base,
	);
});
app.post("/agents/:id/files/write", async (c) => {
	const id = c.req.param("id");
	if (!subagentById(id)?.cwd) agentOr404(id);
	const p = fileWriteParams(
		await act(
			c,
			"files.write",
			{ agent: id },
			{
				params: (x) => {
					fileWriteParams(x);
					return x;
				},
			},
		),
	);
	if (p.path.split("/").includes(".git") || looksSecret(p.path))
		throw err(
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
		throw err(409, "conflict", "File changed on disk since you loaded it.");
	fileEdits.set(key, p.content);
	return c.json({
		path: p.path,
		size: Buffer.byteLength(p.content, "utf8"),
		hash: sha256(p.content),
		savedAt: Date.now(),
	} satisfies Wire.FileWriteResult);
});

const addrAgent = (raw: string) =>
	agentOr404(raw.includes("/") ? raw.slice(raw.indexOf("/") + 1) : raw);
app.get("/agents/:id/git/review", (c) =>
	c.json(prReview(addrAgent(c.req.param("id")))),
);
app.get("/agents/:id/git/review/file", (c) => {
	const path = c.req.query("path");
	if (!path) throw badRequest("path: required");
	return c.json(prReviewFile(addrAgent(c.req.param("id")), path));
});
for (const op of ["comment", "reply", "resolve", "review"] as const) {
	app.post(`/agents/:id/git/${op}`, async (c) => {
		const raw = c.req.param("id");
		return c.json(
			prReviewAct(
				addrAgent(raw),
				op,
				await act(c, `git.${op}`, { agent: raw }),
			),
		);
	});
}
app.get("/agents/:id/git/status", (c) => {
	const a = addrAgent(c.req.param("id"));
	return c.json(gitStatus(a, changesSummary(a, "worktree")));
});
app.get("/agents/:id/git/pr", (c) =>
	c.json(gitPrDetails(addrAgent(c.req.param("id")))),
);
app.post("/agents/:id/git/suggest", async (c) => {
	addrAgent(c.req.param("id"));
	const body = (await jsonBody(c.req.raw)) as { kind?: unknown } | null;
	const llm = mockIntegrationsState.value.llm;
	const base = {
		source: llm.configured ? "llm" : "heuristic",
		...(llm.configured ? { model: llm.harness ?? "Codex" } : {}),
	} as const;
	return c.json(
		(body?.kind === "pr"
			? {
					...base,
					title: "Fix token refresh race with logout",
					body: "## Summary\n- Serialize token refresh with Mutex\n- Prevent stale session writes on logout",
				}
			: {
					...base,
					message: llm.configured
						? "fix(auth): serialize token refresh to avoid logout race"
						: "Update auth refresh and tests",
				}) satisfies Wire.GitSuggestResult,
	);
});
app.post("/agents/:id/git/merge", async (c) => {
	const raw = c.req.param("id");
	const a = addrAgent(raw);
	const params = await act(c, "git.merge", { agent: raw });
	const method =
		params.method === "merge" ||
		params.method === "rebase" ||
		params.method === "squash"
			? params.method
			: "squash";
	const status = gitStatus(a, changesSummary(a, "worktree"));
	const prd = gitPrDetails(a);
	if (!status.branch || status.onDefault)
		throw new GitMockError(
			409,
			"git_refused",
			"Switch to a feature branch before merging.",
		);
	if (prd.pr) gitControl(a, { set: { pr: { ...prd.pr, state: "merged" } } });
	const target = status.defaultBranch ?? "main";
	return c.json({
		ok: true,
		method,
		via: "gh",
		branch: status.branch,
		target,
		prNumber: prd.pr?.number ?? null,
		branchDeleted: params.deleteBranch !== false,
		worktreeRemoved: Boolean(params.removeWorktree),
		message: prd.pr
			? `Merged PR #${prd.pr.number} (${status.branch} -> ${target})`
			: `Merged ${status.branch} -> ${target}`,
	} satisfies Wire.GitMergeResult);
});
for (const op of ["commit", "push", "pr"] as const) {
	app.post(`/agents/:id/git/${op}`, async (c) => {
		const raw = c.req.param("id");
		const a = addrAgent(raw);
		const params = await act(c, `git.${op}`, { agent: raw });
		const s = changesSummary(a, "worktree");
		if (!s.available)
			throw err(
				409,
				"git_refused",
				"The agent's folder is not a git worktree.",
			);
		return c.json(
			op === "commit"
				? gitCommit(a, s, params)
				: op === "push"
					? gitPush(a, params)
					: gitCreatePr(a, params),
		);
	});
}

app.post("/agents/:id/controls/plan", async (c) => {
	const raw = c.req.param("id");
	const a = agentOr404(splitAddress(raw)?.localId ?? raw);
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
	const path = splitAddress(c.req.param("id"))?.localId ?? c.req.param("id");
	const a = agentOr404(path);
	const codexPlan = a.approval?.state !== "pending" && codexPlans.get(path);
	return c.json({ ...mockModes(a), ...(codexPlan ? { codexPlan } : {}) });
});
app.get("/agents/:id/commands", (c) => {
	const raw = c.req.param("id");
	const path = splitAddress(raw)?.localId ?? raw;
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
for (const ep of ["mode", "command"] as const) {
	app.post(`/agents/:id/${ep}`, async (c) => {
		const raw = c.req.param("id");
		const path = splitAddress(raw)?.localId ?? raw;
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
		return c.json(ep === "mode" ? mockSetMode(a!, value) : mockRun(a!, value));
	});
}
app.post("/agents/:id/yolo", async (c) => {
	const raw = c.req.param("id");
	const a = agentOr404(splitAddress(raw)?.localId ?? raw);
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
const queueAgent = (raw: string) => {
	if (!subagentById(raw)) addrAgent(raw);
	return raw;
};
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

app.get("/diagnostics", (c) => c.json(diagnosticsList()));
app.get("/diagnostics/:id", async (c) => {
	const refresh = c.req.query("refresh") ?? null;
	if (refresh !== null && refresh !== "0" && refresh !== "1")
		throw badRequest("refresh: 0 or 1");
	const note = clientErrorNote(clientErrorState.tracker.summary());
	const m = await machineDiagnostics(
		c.req.param("id"),
		// As the daemon's `redactReport`: the app gets each check as a sentence.
		note
			? [
					{
						group: "daemon",
						level: "note",
						text: checkSentence(note.text),
						fix: fixSentence(note.fix),
					},
				]
			: [],
	);
	if (!m) throw notFound("no such machine in the pool");
	return c.json(m);
});
app.get("/usage", (c) =>
	c.json(
		usageReport(
			enumParam(c, "period", ["24h", "7d", "30d", "90d"] as const) ?? "7d",
			Number(c.req.query("tz") ?? 0) || 0,
		),
	),
);
app.get("/agents/:id/usage", (c) =>
	c.json(agentUsage(agentOr404(c.req.param("id")))),
);
app.put("/usage/prices", async (c) => {
	const b = (await jsonBody(c.req.raw)) as {
		model?: string;
		price?: Record<string, number> | null;
	};
	if (!b.model || b.price === undefined) throw badRequest("model, price");
	try {
		return c.json(setPrice(b.model, b.price));
	} catch (e) {
		throw badRequest((e as Error).message);
	}
});
// The capture run turns on session sharing. No mock session is shareable.
app.get("/agents/:id/sharing", (c) => c.json({ available: false }));
app.get("/usage/limits", (c) => c.json(usageLimits()));
app.put("/usage/limits", async (c) => {
	try {
		return c.json(setLimitSettings((await jsonBody(c.req.raw)) as object));
	} catch (e) {
		throw badRequest((e as Error).message);
	}
});
app.post("/acting/options", async (c) => {
	const body = (await jsonBody(c.req.raw)) as {
		op?: string;
		agent?: string;
		machine?: string;
		params?: unknown;
	};
	if (!body.op) throw badRequest("op: required");
	if (!(body.agent ? !!splitAddress(body.agent) : !!body.machine))
		throw badRequest(
			"an action on this machine uses your passkey session; no options needed",
		);
	return c.json(
		await passkeys.actOptions(LOGIN, rpOf(c.req.raw), {
			op: body.op,
			target: actTarget(body),
			digest: actDigest(body.params ?? null),
		}),
	);
});

mountObservatoryRoutes(app);
mountTerminalRoutes(app);

app.post("/agents/:id/stop", (c) => {
	if (!has("stop"))
		throw err(501, "not_implemented", "stopping agents is not available yet");
	requireSession(c.req.raw);
	const a = agentOr404(c.req.param("id"));
	const running = a.status === "busy" || a.status === "needs-you";
	if (running && !a.fixed) {
		a.status = "idle";
		a.statusSince = Date.now();
	}
	return c.json({
		agentId: a.id,
		result: running ? "interrupted" : "not-running",
		via: "mock",
	} satisfies W.StopResult);
});

app.get("/push/key", (c) => c.json({ publicKey: vapid.publicKey }));
for (const ep of ["subscribe", "unsubscribe"] as const) {
	app.post(`/push/${ep}`, async (c) => {
		requireSession(c.req.raw);
		const b = (await jsonBody(c.req.raw)) as { endpoint?: string };
		if (ep === "subscribe" && b.endpoint)
			pushPrefs.set(b.endpoint, pushPrefs.get(b.endpoint) ?? {});
		return c.json({ ok: true });
	});
}
app.get("/push/turns/:token", (c) => {
	const agentId = turnRefs.get(c.req.param("token"));
	if (!agentId) throw notFound("that notification is too old");
	return c.json({ agentId });
});
const mockPreferences = new Map<
	string,
	{ value: unknown; updatedAt: number }
>();
app.get("/preferences", (c) => {
	const preferences: Record<string, unknown> = {};
	for (const [k, v] of mockPreferences) preferences[k] = v.value;
	return c.json({ preferences });
});
app.get("/preferences/:key", (c) => {
	const key = c.req.param("key");
	const entry = mockPreferences.get(key);
	if (!entry) {
		return c.json(
			{ error: { code: "not_found", message: "preference not found" } },
			404,
		);
	}
	return c.json({ key, value: entry.value, updatedAt: entry.updatedAt });
});
app.put("/preferences/:key", async (c) => {
	const key = c.req.param("key");
	const body = (await c.req.json().catch(() => ({}))) as { value?: unknown };
	if (body.value === undefined) {
		return c.json(
			{ error: { code: "bad_request", message: "value is required" } },
			400,
		);
	}
	const entry = { value: body.value, updatedAt: Date.now() };
	mockPreferences.set(key, entry);
	return c.json({ key, ...entry });
});
app.delete("/preferences/:key", (c) => {
	const removed = mockPreferences.delete(c.req.param("key"));
	return c.json({ ok: true, removed });
});

app.post("/push/settings", async (c) => {
	const b = (await jsonBody(c.req.raw)) as Wire.PushSettingsRequest;
	if (typeof b.endpoint !== "string") throw badRequest("endpoint");
	const held = pushPrefs.get(b.endpoint);
	if (held) {
		const p = held.policy ?? defaultPolicy(b.deviceZone ?? "UTC");
		held.policy = {
			...p,
			...b.policy,
			categories: { ...p.categories, ...b.policy?.categories },
		};
		if (b.turns) held.turns = b.turns;
		if (typeof b.inApp === "boolean") held.inApp = b.inApp;
		if (typeof b.previews === "boolean") held.previews = b.previews;
		if (typeof b.commandApprovals === "boolean")
			held.commandApprovals = b.commandApprovals;
	}
	return c.json({
		subscribed: !!held,
		chosen: held?.turns !== undefined,
		policy: held?.policy,
		nextSendAt: null,
		turns: held?.turns ?? b.turns ?? "errors",
		inApp: held?.inApp ?? b.inApp ?? true,
		previews: held?.previews ?? b.previews ?? true,
		commandApprovals: held?.commandApprovals ?? b.commandApprovals ?? false,
	});
});

const requireApprovals = () => {
	if (!has("approvals"))
		throw err(501, "not_implemented", "approvals are not available yet");
};
app.post("/passkeys/register/options", async (c) => {
	requireApprovals();
	const body = (await jsonBody(c.req.raw)) as { label?: string };
	return c.json({
		options: await passkeys.registrationOptions(LOGIN, rpOf(c.req.raw), {
			label: String(body.label ?? "browser"),
		}),
	});
});
app.post("/passkeys/register/verify", async (c) => {
	requireApprovals();
	const body = (await jsonBody(c.req.raw)) as { response?: unknown };
	const info = await passkeys.verifyRegistration(
		LOGIN,
		rpOf(c.req.raw),
		body.response,
	);
	security("passkey-added", `New passkey '${info.label}' added on studio`);
	return c.json({
		...info,
		...userSessions.issue(LOGIN, info.label, deviceOf(c.req.raw)),
	});
});
app.get("/passkeys", (c) => {
	requireApprovals();
	return c.json({ items: passkeys.list() });
});
app.post("/passkeys/:id/remove", (c) => {
	requireApprovals();
	requireSession(c.req.raw);
	const id = c.req.param("id");
	const label = passkeys.list().find((k) => k.id === id)?.label;
	if (!passkeys.remove(id)) throw notFound("no such passkey");
	security("passkey-removed", `Passkey '${label}' removed on studio`);
	return c.json({ ok: true });
});
app.get("/approvals/:id", (c) => {
	requireApprovals();
	return c.json(findApproval(c.req.param("id")).approval);
});

async function handleApprovalAction(
	req: Request,
	id: string,
	action: "options" | "decide",
) {
	requireApprovals();
	const { agent, approval } = findApproval(id);
	const body = (await jsonBody(req)) as {
		decision?: W.ApprovalDecision;
		note?: string;
		answer?: unknown;
		assertion?: unknown;
		inputHash?: unknown;
		sessionRules?: unknown;
	};
	const decision = body.decision;
	if (!decision || !DECISIONS.includes(decision))
		throw badRequest("decision: allow-once, allow-session, deny or answer");
	const isPerm = (approval.kind ?? "permission") === "permission";
	if (isPerm === (decision === "answer"))
		throw badRequest(
			isPerm
				? "a permission prompt takes allow-once, allow-session or deny"
				: `this ${approval.kind} takes decision "answer"`,
		);
	let answer: W.InteractionAnswer | null = null;
	if (decision === "answer" && approval.prompt) {
		try {
			answer = cleanAnswer(body.answer, approval.prompt);
		} catch (e) {
			throw badRequest((e as Error).message);
		}
	}
	const rp = rpOf(req);
	if (action === "options") {
		if (approval.outcome)
			throw err(409, "decided", approval.outcome, { approval });
		if (!passkeys.has(LOGIN, rp)) return json({ register: true });
		return json({
			options: await passkeys.assertionOptions(
				LOGIN,
				rp,
				binding(approval, decision, body.note, answer),
			),
		});
	}
	if (approval.outcome) return json({ won: false, approval });
	const me = deviceOf(req);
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
	const method =
		signed.method === "passkey session" ? signed.method : proverMethod(me.os);
	const device = proverLabel(me) ?? "browser";
	const t = new Date().toLocaleTimeString([], {
		hour: "2-digit",
		minute: "2-digit",
	});
	const pushApp = (a: W.Approval) =>
		broadcastEvent("approval", { approval: a });
	if (answer) {
		const done: W.Approval = {
			...approval,
			answer,
			state: answerApproves(answer, approval.prompt ?? null)
				? "allowed"
				: "denied",
			outcome: `${answerLabel(answer, approval.prompt ?? null)} by You · ${method} on ${device} · ${t}`,
		};
		Object.assign(agent, {
			approval: done,
			needs: undefined,
			status: "busy",
			statusSince: Date.now(),
		});
		pushApp(done);
		broadcastAttention();
		return json({ won: true, approval: done });
	}
	const what =
		decision === "deny"
			? "Denied"
			: decision === "allow-session"
				? "Allowed for session"
				: "Allowed once";
	const done: W.Approval = {
		...approval,
		state: decision === "deny" ? "denied" : "allowed",
		outcome: `${what} by You · ${method} on ${device} · ${t}`,
	};
	if (agent !== FIX.auth) {
		Object.assign(agent, {
			status: "busy",
			needs: undefined,
			approval: undefined,
			statusSince: Date.now(),
		});
		pushApp(done);
	}
	broadcastAttention();
	return json({ won: true, approval: done });
}

for (const action of ["options", "decide"] as const)
	app.post(`/approvals/:id/${action}`, (c) =>
		handleApprovalAction(c.req.raw, c.req.param("id"), action),
	);

app.get("/facets", (c) =>
	c.json(
		facets(
			c.req.query("selector"),
			enumParam(c, "facet", FACET_KEYS),
			c.req.query("q"),
			intParam(c, "top", 8, 100),
		),
	),
);
app.get("/search", (c) => c.json(search(c.req.query("q") ?? "")));
app.get("/sessions/saved", (c) => c.json({ items: [] }));
app.get("/search/messages", (c) => {
	const text = c.req.query("q") ?? "";
	if (text.length > 200) throw badRequest("q: too long");
	if (c.req.query("saved") === "1")
		return c.json({ q: text, hits: [], agents: [] });
	const one = c.req.query("agent");
	if (one) {
		const a = agentOr404(subagentById(one)?.parentId ?? one);
		const link = machineByName.get(a.machineId)?.link;
		if (link === "asleep" || link === "daemon-down")
			throw err(504, "unreachable", `${a.machine} is unreachable`, {
				machine: a.machine,
			});
	}
	return c.json(
		searchMessages(text, agents, {
			row,
			...(one ? { agent: one } : {}),
			unreachable: (a) => {
				const link = machineByName.get(a.machineId)?.link;
				return link === "asleep" || link === "daemon-down";
			},
		}),
	);
});
app.post("/send", async (c) =>
	c.json(
		doSend({
			...subagentSend(parseSend(await jsonBody(c.req.raw))),
			proven: sessionOf(c.req.raw) !== null,
		}),
	),
);
// A sent message with every kind of result, so #/broadcast-results/report-one
// shows a normal report (the UI audit capture and the overflow check open it).
function seedReport() {
	const [id, now] = ["report-one", Date.now() - 12 * 60_000];
	const message: W.Message = {
		id,
		threadId: id,
		fromId: `user:${LOGIN}`,
		fromName: "user",
		to: "project=apparish",
		body: "Review the auth migration before Friday. Reply with the tables you changed and any step that needs a person.",
		priority: "normal",
		replyTo: null,
		expectReply: true,
		createdAt: now,
	};
	const s: Sent = {
		message,
		receipts: new Map(),
		replies: [],
		plan: new Map(),
	};
	const rows: [W.ReceiptState, string | null, string?][] = [
		[
			"replied",
			null,
			"Changed users and sessions. The backfill for sessions.device_id needs a person to start it after the deploy.",
		],
		["replied", null, "No tables changed on my side."],
		["read", null],
		["delivered", "in its conversation"],
		["held", "held by the agent's inbound policy"],
		["refused", "the agent refuses messages"],
		["failed", "harness socket closed"],
		["queued", "waiting, the machine is offline"],
	];
	const targets = agents.filter((a) => a.project === "apparish");
	for (const [i, [state, detail, reply]] of rows.entries()) {
		const a = targets[i];
		if (!a) break;
		s.receipts.set(a.id, {
			messageId: id,
			agentId: a.id,
			agentName: a.name,
			state,
			via: state === "queued" || state === "failed" ? null : "socket",
			detail,
			updatedAt: now + (i + 1) * 20_000,
			machineId: a.machineId,
			machine: a.machine,
			harness: a.harness,
			...(reply ? { reply } : {}),
		});
		if (reply)
			s.replies.push({
				id: `m_report_reply_${i}`,
				threadId: id,
				fromId: a.id,
				fromName: a.name,
				to: "user",
				body: reply,
				priority: "normal",
				replyTo: id,
				expectReply: false,
				createdAt: now + (i + 1) * 20_000,
				from: {
					id: a.id,
					name: a.name,
					harness: a.harness,
					project: a.project,
				},
			} as Sent["replies"][number]);
	}
	sent.set(id, s);
}
seedReport();
app.get("/messages/:id/receipts", (c) => {
	const s = sent.get(c.req.param("id"));
	if (!s) throw notFound(`no message ${c.req.param("id")}`);
	return c.json(
		receiptsOf(s, {
			state: enumParam(c, "state", RECEIPT_STATES),
			cursor: c.req.query("cursor"),
			limit: intParam(c, "limit", 100, 500),
		}),
	);
});
app.put("/subscriptions/:id", async (c) => {
	const sub = parseSubscription(await jsonBody(c.req.raw));
	const s = streams.get(c.req.param("id"));
	if (!s) {
		if (c.req.query("ifOpen") === "1") return c.json({ ok: false });
		throw notFound("no such stream; open /events again");
	}
	setSubscription(s, sub);
	return c.json({ ok: true });
});
app.get(
	"/qr",
	() =>
		new Response("<svg xmlns='http://www.w3.org/2000/svg'/>", {
			headers: { "Content-Type": "image/svg+xml; charset=utf-8" },
		}),
);
mountFlightDeckRoutes(app);
mountRoomsRoutes(app);
mountHostedRoutes(app);
app.get("/events", (c) => openStream(c.req.raw));

const SECURITY_HEADERS: Record<string, string> = {
	"Content-Security-Policy": CSP,
	"X-Content-Type-Options": "nosniff",
	"Referrer-Policy": "no-referrer",
	"X-Frame-Options": "DENY",
	"Cross-Origin-Opener-Policy": "same-origin",
};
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

// Most of the start time. The browser tests start many servers and few of them
// search; the first search fills the index then.
if (process.env.PULSAR_E2E_PIPE !== "1") warmSearch(agents);
/** A request may have changed the state: the next test needs a new server. */
let e2eDirty = false;

const server = Bun.serve({
	port: PORT,
	hostname: "127.0.0.1",
	idleTimeout: 0,
	async fetch(req) {
		if (req.method !== "GET" && req.method !== "HEAD") e2eDirty = true;
		const url = new URL(req.url);
		let res: Response;
		if (url.pathname.startsWith("/api/v1/") || url.pathname === "/api/v1") {
			res = await app.fetch(req);
			if (!res.headers.has("Cache-Control") || res.status !== 200)
				res.headers.set("Cache-Control", "no-store");
		} else if (url.pathname === "/api/plugins/web/extensions") {
			res = new Response(
				JSON.stringify({ themes: [], views: [], scripts: [] }),
				{
					status: 200,
					headers: {
						"Content-Type": "application/json",
						"Cache-Control": "no-store",
					},
				},
			);
		} else {
			res = await staticFile(req, url);
		}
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
if (process.env.PULSAR_E2E_PIPE === "1") {
	process.stdin.on("close", () => process.exit(0));
	process.stdin.on("end", () => process.exit(0));
	process.stdin.resume();
}
