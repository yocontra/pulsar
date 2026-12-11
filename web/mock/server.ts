import { existsSync } from "node:fs";
import { join } from "node:path";
import { Hono } from "hono";
import { clientErrorNote } from "../../src/diagnostics/client-errors.ts";
import { generateVapidKeys } from "../../src/push/webpush.ts";
import { RpcError } from "../../src/rpc.ts";
import { matches, parseSelector, type Selector } from "../../src/selector.ts";
import { needsDetail as interactionDetail } from "../../src/service/interactions.ts";
import { serveStatic } from "../../src/transport/static.ts";
import type * as W from "../src/api/types.ts";
import { mountBackdoorRoutes, mountEarlyBackdoorRoutes } from "./backdoors.ts";
import { mountControlRoutes } from "./controls.ts";
import {
	agentById,
	agents,
	BLOCKS,
	type MockAgent,
	machineByName,
	machineReason,
	machines,
	OMP_BLOCKS,
} from "./data.ts";
import { diagnosticsList, machineDiagnostics } from "./diagnostics.ts";
import { mountFileRoutes } from "./files.ts";
import { mockHitl, mountFlightDeckRoutes } from "./flightdeck.ts";
import { GitMockError, mountGitRoutes } from "./git.ts";
import {
	ApiError,
	address,
	agentOr404,
	apiError,
	badRequest,
	bodyObj,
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
	has,
	holdFor,
	identityState,
	intParam,
	json,
	jsonBody,
	LOCAL,
	LOGIN,
	mockRead,
	mountAuthRoutes,
	notFound,
	ok,
	PORT,
	param,
	passkeys,
	requireSession,
	rpOf,
	servedBuild,
	sessionOf,
	transcriptHolds,
	turnRefs,
	WAKES,
	web,
} from "./http.ts";
import { CHART, SAMPLE_PDF, SCREENSHOT } from "./images.ts";
import { mountLaunchRoutes } from "./launch.ts";
import { mountObservatoryRoutes } from "./observatory.ts";
import {
	advanceReceipts,
	mountSendRoutes,
	QueueMockError,
	receiptsOf,
	sent,
} from "./queue.ts";
import { mountRoomsRoutes, setRoomsRowHelper } from "./rooms.ts";
import { mountSearchRoutes, warmSearch } from "./search.ts";
import {
	broadcastAttention,
	broadcastEvent,
	openStream,
	parseSubscription,
	setSseDeps,
	setSubscription,
	streams,
	write,
} from "./sse.ts";
import {
	subagentById,
	subagentCounts,
	subagentList,
	subagentTranscript,
} from "./subagents.ts";
import { mountTerminalRoutes } from "./terminals.ts";
import { findImage, page as transcriptPage } from "./transcript.ts";
import {
	agentUsage,
	setLimitSettings,
	setPrice,
	usageLimits,
	usageReport,
} from "./usage.ts";

const needsDetail = (a: MockAgent): string | null =>
	a.needs === "approval"
		? a.approval
			? interactionDetail(
					a.approval.kind ?? "permission",
					a.approval.tool,
					a.approval.prompt ?? null,
				)
			: null
		: a.needs === "terminal"
			? "Waiting in the terminal: permission prompt"
			: (a.question ?? null);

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
		pid,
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
		...(subs ? { subagents: subs } : {}),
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
	return [...list].sort((a, b) =>
		sort === "name"
			? byName(a, b)
			: sort === "recent"
				? b.lastActive - a.lastActive || byName(a, b)
				: sort === "busy"
					? Number(b.status === "busy") - Number(a.status === "busy") ||
						byName(a, b)
					: STATE_RANK[a.status] - STATE_RANK[b.status] ||
						b.lastActive - a.lastActive ||
						byName(a, b),
	);
}
function wakeTotals(list: { wake: W.Wake }[]): Record<W.Wake, number> {
	const t = Object.fromEntries(WAKES.map((w) => [w, 0])) as Record<
		W.Wake,
		number
	>;
	for (const a of list) t[a.wake]++;
	return t;
}
function page<T>(
	all: T[],
	cursor: string | null | undefined,
	limit: number,
): W.Page<T> {
	let offset = 0;
	if (cursor) {
		const n = /^o(\d{1,9})$/.exec(
			Buffer.from(cursor, "base64url").toString(),
		)?.[1];
		if (n === undefined) throw badRequest("bad cursor");
		offset = Number(n);
	}
	const items = all.slice(offset, offset + limit);
	const next = offset + items.length;
	return {
		items,
		total: all.length,
		nextCursor:
			next < all.length ? Buffer.from(`o${next}`).toString("base64url") : null,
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
	return {
		id,
		kind: "project",
		label: project ?? "(no project)",
		selector:
			project === null
				? idTerm(list)
				: [within ? term("machine", within) : null, term("project", project)]
						.filter(Boolean)
						.join(" "),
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
const vapid = generateVapidKeys();
const pushPrefs = new Map<string, Record<string, unknown>>();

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
		return json({ error: { code: e.code, message: e.message } }, e.status);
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

const buildMockHello = (req: Request): W.Hello & Record<string, unknown> => {
	const me = deviceOf(req);
	return {
		version: "2.0.0-mock",
		machineId: LOCAL,
		machine: LOCAL,
		fedProtocol: [1, 1],
		features: FEATURES,
		you: { login: LOGIN, node: me.node, name: me.name },
		appUrl: "https://studio.tail1234.ts.net:7337/",
		workers: machines
			.filter((m) => m.link === "tailnet" || m.link === "local")
			.map((m) => m.name),
		machines: machines.length,
		agents: agents.filter((a) => a.status !== "offline").length,
		firstRun: false,
		...(process.env.PULSAR_E2E_TOKEN
			? { e2eToken: process.env.PULSAR_E2E_TOKEN }
			: {}),
		session: sessionOf(req),
		canSession: passkeys.has(LOGIN, rpOf(req)),
		persistSession: !me.pulsarNode,
		...(servedBuild() ? { webBuild: servedBuild() } : {}),
	};
};
const treePage = (c: Parameters<typeof intParam>[0]) =>
	page(
		treeNodes(
			enumParam(c, "group", ["machines", "projects"] as const) ?? "machines",
			c instanceof URLSearchParams ? c.get("filter") : c.req.query("filter"),
			enumParam(c, "sort", TREE_SORTS),
		),
		c instanceof URLSearchParams ? c.get("cursor") : c.req.query("cursor"),
		intParam(c, "limit", 50, 500),
	);
const recentItems = (limit: number) => ({
	items: sortAgents(
		agents.filter((a) => a.status !== "offline" && !a.softArchived),
		"recent",
	)
		.slice(0, limit)
		.map(row),
});

mountAuthRoutes(app, {
	security: (kind, message) =>
		broadcastEvent("security", {
			kind,
			message,
			node: "studio",
			at: Date.now(),
		}),
	approval: (a) => broadcastEvent("approval", { approval: a }),
	attention: broadcastAttention,
});
mountLaunchRoutes(app, LOCAL);
mountFileRoutes(app);
mountGitRoutes(app);
mountControlRoutes(app);
mountObservatoryRoutes(app);
mountTerminalRoutes(app);
mountSearchRoutes(app, {
	agents,
	row,
	matching,
	sortAgents,
	groupBy,
	machineNodeId,
	projectNodeId,
});
mountSendRoutes(app, {
	row,
	matching,
	sortAgents,
	wakeTotals,
	echoTranscript: (id, e) => {
		for (const st of streams.values())
			if (st.push && st.sub.session === id)
				write(st, "transcript", { agent: id, events: [e] });
	},
});
mountFlightDeckRoutes(app);
mountRoomsRoutes(app);

app.get("/hello", (c) => c.json(buildMockHello(c.req.raw)));
app.get("/bootstrap", (c) =>
	c.json({
		hello: buildMockHello(c.req.raw),
		tree: treePage(c),
		attention: attention(),
		recent: recentItems(10),
	}),
);
app.get("/tree", (c) => c.json(treePage(c)));
app.get("/tree/:id/children", (c) =>
	c.json(
		page(
			childNodes(
				param(c),
				c.req.query("filter"),
				enumParam(c, "sort", TREE_SORTS),
			),
			c.req.query("cursor"),
			intParam(c, "limit", 100, 1000),
		),
	),
);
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
	mockRead.set(id, Math.max(at, mockRead.get(id) ?? 0));
	return ok(c);
});
app.get("/project-overlaps", (c) => c.json({ items: [], skipped: 0 }));
app.get("/attention", (c) => c.json(attention()));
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
	const pg = page(all, c.req.query("cursor"), intParam(c, "limit", 50, 500));
	return c.json({
		...pg,
		items: pg.items.map(row),
		machines: new Set(all.map((a) => a.machineId)).size,
		totals: wakeTotals(all),
	} satisfies W.AgentsPage);
});
app.get("/agents/:id/subagents", (c) => {
	const a = agentOr404(param(c));
	return c.json(
		subagentList(a.id) ?? { agentId: a.id, items: [], total: 0, running: 0 },
	);
});
app.get("/subagents/:id", (c) => {
	const id = param(c);
	const sub = subagentById(id);
	if (!sub) throw notFound(`no subagent ${id}`);
	return c.json(sub);
});
app.get("/agents/:id", (c) => {
	const id = param(c);
	const a = agentOr404(id);
	if (a.status === "offline") throw notFound(`no agent ${id}`);
	return c.json(row(a));
});
app.get("/agents/:id/transcript/images/:imageId", (c) => {
	const a = agentOr404(param(c));
	const imageId = param(c, "imageId");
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
	const id = param(c);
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
app.get("/diagnostics", (c) => c.json(diagnosticsList()));
app.get("/diagnostics/:id", async (c) => {
	const refresh = c.req.query("refresh") ?? null;
	if (refresh !== null && refresh !== "0" && refresh !== "1")
		throw badRequest("refresh: 0 or 1");
	const note = clientErrorNote(clientErrorState.tracker.summary());
	const m = await machineDiagnostics(
		param(c),
		note ? [{ group: "daemon", level: "note", ...note }] : [],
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
app.get("/agents/:id/usage", (c) => c.json(agentUsage(agentOr404(param(c)))));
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
app.get("/usage/limits", (c) => c.json(usageLimits()));
app.put("/usage/limits", async (c) => {
	try {
		return c.json(setLimitSettings(await bodyObj(c.req.raw)));
	} catch (e) {
		throw badRequest((e as Error).message);
	}
});
app.post("/agents/:id/stop", (c) => {
	if (!has("stop"))
		throw err(501, "not_implemented", "stopping agents is not available yet");
	requireSession(c.req.raw);
	const a = agentOr404(param(c));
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
app.get("/push/turns/:token", (c) => {
	const agentId = turnRefs.get(param(c, "token"));
	if (!agentId) throw notFound("that notification is too old");
	return c.json({ agentId });
});
app.post("/push/settings", async (c) => {
	const b = await bodyObj(c.req.raw);
	if (typeof b.endpoint !== "string") throw badRequest("endpoint");
	const held = pushPrefs.get(b.endpoint);
	if (held)
		for (const k of ["turns", "inApp", "previews", "commandApprovals"] as const)
			if (b[k] !== undefined) held[k] = b[k];
	return c.json({
		subscribed: !!held,
		chosen: held?.turns !== undefined,
		turns: (held?.turns ?? b.turns ?? "errors") as string,
		inApp: Boolean(held?.inApp ?? b.inApp ?? true),
		previews: Boolean(held?.previews ?? b.previews ?? true),
		commandApprovals: Boolean(
			held?.commandApprovals ?? b.commandApprovals ?? false,
		),
	});
});
app.put("/subscriptions/:id", async (c) => {
	const sub = parseSubscription(await jsonBody(c.req.raw));
	const s = streams.get(param(c));
	if (!s) {
		if (c.req.query("ifOpen") === "1") return c.json({ ok: false });
		throw notFound("no such stream; open /events again");
	}
	setSubscription(s, sub);
	return ok(c);
});
app.get(
	"/qr",
	() =>
		new Response("<svg xmlns='http://www.w3.org/2000/svg'/>", {
			headers: { "Content-Type": "image/svg+xml; charset=utf-8" },
		}),
);
app.get("/events", (c) => openStream(c.req.raw));
for (const ep of ["subscribe", "unsubscribe"] as const) {
	app.post(`/push/${ep}`, async (c) => {
		requireSession(c.req.raw);
		const b = await bodyObj(c.req.raw);
		if (ep === "subscribe" && typeof b.endpoint === "string" && b.endpoint)
			pushPrefs.set(b.endpoint, pushPrefs.get(b.endpoint) ?? {});
		return ok(c);
	});
}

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
		await new Promise((r) => setTimeout(r, web.htmlDelayMs));
	return new Response(r.body, { status: r.status, headers: r.headers });
}

warmSearch(agents);
const server = Bun.serve({
	port: PORT,
	hostname: "127.0.0.1",
	idleTimeout: 0,
	async fetch(req) {
		const url = new URL(req.url);
		const isApi =
			url.pathname.startsWith("/api/v1/") || url.pathname === "/api/v1";
		const res = isApi ? await app.fetch(req) : await staticFile(req, url);
		if (isApi && (!res.headers.has("Cache-Control") || res.status !== 200))
			res.headers.set("Cache-Control", "no-store");
		const csp = res.headers.get("Content-Security-Policy");
		for (const [k, v] of Object.entries(SECURITY_HEADERS)) {
			if (k === "Content-Security-Policy" && csp?.startsWith("sandbox"))
				continue;
			res.headers.set(
				k,
				k === "X-Frame-Options" && csp?.startsWith("sandbox allow-scripts")
					? "SAMEORIGIN"
					: v,
			);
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
