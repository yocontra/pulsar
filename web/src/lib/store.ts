import {
	ApiError,
	api,
	type FailureKind,
	onPeerSession,
} from "../api/client.ts";
import type {
	AgentRow,
	AttentionItem,
	Feature,
	Hello,
	Subscription,
	TreeNode,
} from "../api/types.ts";
import { effect, signal } from "../base/signals.ts";
import { readJsonStorage, writeStorage } from "../base/storage.ts";
import {
	type EndedApprovalRecord,
	selectApprovalItem,
} from "./approval-item.ts";
import { reachable, reloadApp } from "./reach.ts";
import {
	clearSnapshot,
	makeSnapshot,
	readSnapshot,
	type SnapshotBranch,
	writeSnapshot,
} from "./snapshot.ts";

/** The part of `data/bridge.ts` that the store calls. The entry point gives
 * the loader, so this file does not import the data layer. */
type Bridge = {
	refetchTop(): unknown;
	loadMore(branchId: string): Promise<void>;
	refreshAll(): Promise<void>;
	restoreReads(): Promise<void>;
	startBridge(firstHello?: Promise<Hello>): void;
};
type BridgeLoader = () => Promise<Bridge>;
let bridgeLoader: BridgeLoader | null = null;
let giveLoader: (load: BridgeLoader) => void = () => {};
const loaderSet = new Promise<BridgeLoader>((resolve) => {
	giveLoader = resolve;
});
export function setDataLayer(load: BridgeLoader) {
	bridgeLoader = load;
	giveLoader(load);
}
let bridgeLoad: Promise<Bridge> | null = null;
export function dataLayer(): Promise<Bridge> {
	// A call that comes before `setDataLayer` waits for the loader.
	bridgeLoad ??= bridgeLoader
		? bridgeLoader()
		: loaderSet.then((load) => load());
	return bridgeLoad;
}
function withData(fn: (b: Bridge) => unknown) {
	void dataLayer().then(fn);
}

function load<T>(key: string, fallback: T): T {
	return readJsonStorage<T>(`pulsar.${key}`, fallback);
}
function save(key: string, value: unknown) {
	try {
		const s = JSON.stringify(value);
		if (s.length < 200_000) writeStorage(`pulsar.${key}`, s);
	} catch {}
}

export const hello = signal<Hello | null>(null);
export const toast = signal<{
	text: string;
	tone: "ok" | "warn";
	duration: number;
} | null>(null);
let toastTimer: ReturnType<typeof setTimeout> | undefined;
export function showToast(text: string, tone: "ok" | "warn" = "ok", ms = 4000) {
	clearTimeout(toastTimer);
	toast.value = { text, tone, duration: ms || Infinity };
	if (ms)
		toastTimer = setTimeout(() => {
			toast.value = null;
		}, ms);
}

export const can = (f: Feature) => hello.value?.features.includes(f) ?? false;
export const failure = signal<{ kind: FailureKind; detail?: string } | null>(
	null,
);
export function offlineView() {
	const kind = failure.value?.kind;
	return (
		!!hello.value &&
		!hello.value.sharedAccess &&
		(kind === "offline" || kind === "daemon-down")
	);
}
export const streamState = signal<
	"connecting" | "open" | "retrying" | "closed"
>("connecting");
export const attention = signal<AttentionItem[]>([]);
export const securityVersion = signal(0);
export const roomsVersion = signal(0);
export const flightDeckVersion = signal(0);
export function bumpRoomEvent() {
	roomsVersion.value++;
}

export function setBadge(count: number) {
	const n = navigator as Navigator & {
		setAppBadge?: (n: number) => Promise<void>;
		clearAppBadge?: () => Promise<void>;
	};
	try {
		void (count ? n.setAppBadge?.(count) : n.clearAppBadge?.())?.catch(
			() => {},
		);
	} catch {}
}

export const approvals = signal<Map<string, EndedApprovalRecord>>(new Map());

export function approvalItem(agentId: string): AttentionItem | undefined {
	return selectApprovalItem(
		agentId,
		attention.value,
		approvals.value.values(),
		Date.now(),
		findAgent,
	);
}
export function terminalItem(agentId: string): AttentionItem | undefined {
	return attention.value.find(
		(a) => a.agent.id === agentId && a.kind === "terminal",
	);
}
export const recent = signal<AgentRow[]>([]);

export type Sort = "needs" | "busy" | "recent" | "name";
export const TREE_GROUP = "machines" as const;
export const filter = signal("");
export const sort = signal<Sort>("recent");

export interface Pin {
	id: string;
	kind: TreeNode["kind"];
	name: string;
	selector: string;
	agentId?: string;
}
export const pins = signal<Pin[]>(load<Pin[]>("pins", []));
effect(() => save("pins", pins.value));

export function togglePin(n: TreeNode) {
	const has = pins.value.some((p) => p.id === n.id);
	pins.value = has
		? pins.value.filter((p) => p.id !== n.id)
		: [
				...pins.value,
				{
					id: n.id,
					kind: n.kind,
					name: n.label,
					selector: n.selector,
					agentId: n.agent?.id,
				},
			];
}

export const selection = signal<Set<string>>(new Set());
export function toggleSelect(id: string) {
	const s = new Set(selection.value);
	if (s.has(id)) s.delete(id);
	else s.add(id);
	selection.value = s;
}

interface Branch {
	ids: string[];
	nextCursor: string | null;
	total: number;
	loading: boolean;
}
export const nodes = new Map<string, TreeNode>();
const agentNodes = new Map<string, string>();
export function putNode(n: TreeNode) {
	nodes.set(n.id, n);
	if (n.agent) agentNodes.set(n.agent.id, n.id);
}
export function agentNode(agentId: string): TreeNode | undefined {
	const id = agentNodes.get(agentId);
	return id ? nodes.get(id) : undefined;
}
export const branches = new Map<string, Branch>();
export const treeVersion = signal(0);
let bumpQueued = false;
export function bumpTree() {
	if (bumpQueued) return;
	bumpQueued = true;
	queueMicrotask(() => {
		bumpQueued = false;
		treeVersion.value++;
	});
}

const expandedKey = () => `expanded.${TREE_GROUP}`;
export const expanded = signal<Set<string>>(
	new Set(load<string[] | null>(expandedKey(), null) ?? []),
);
let expansionRemembered = load<string[] | null>(expandedKey(), null) !== null;
effect(() => {
	// An empty set before the first tree is not a choice of the user.
	const ids = [...expanded.value];
	if (expansionRemembered || ids.length) save(expandedKey(), ids);
});

let lastInteraction = 0;
export function noteInteraction() {
	lastInteraction = Date.now();
}

export function expansionPending() {
	return !expansionRemembered && !filter.peek();
}

export function treeLoaded(top: TreeNode[]) {
	liveTree = true;
	applyDefaultExpansion(top);
	if (!filter.peek()) save("lastKnown", top.slice(0, 60));
}

function applyDefaultExpansion(top: TreeNode[]) {
	if (expansionRemembered || filter.peek()) return;
	expansionRemembered = true;
	const h = hello.peek();
	const small = h ? h.machines <= 3 || h.agents <= 30 : false;
	const next = new Set(expanded.peek());
	for (const n of top) if (n.link === "local" || small) next.add(n.id);
	for (const p of pins.peek()) if (p.kind !== "agent") next.add(p.id);
	expanded.value = next;
}

export function loadMore(branchId: string) {
	const b = branches.get(branchId);
	if (!b || b.loading || !b.nextCursor) return;
	b.loading = true;
	bumpTree();
	withData((d) => d.loadMore(branchId));
}

export function setExpanded(id: string, open: boolean) {
	const next = new Set(expanded.value);
	if (open) next.add(id);
	else next.delete(id);
	expanded.value = next;
	if (open && !branches.has(id)) {
		branches.set(id, { ids: [], nextCursor: null, total: 0, loading: true });
		bumpTree();
	}
}
export const toggleExpanded = (id: string) =>
	setExpanded(id, !expanded.value.has(id));

export function resetTree() {
	nodes.clear();
	agentNodes.clear();
	branches.clear();
	expanded.value = new Set(load<string[] | null>(expandedKey(), null) ?? []);
	expansionRemembered = load<string[] | null>(expandedKey(), null) !== null;
	bumpTree();
}

setInterval(() => {
	if (
		document.hidden ||
		failure.value ||
		streamState.peek() === "open" ||
		Date.now() - lastInteraction < 5000
	)
		return;
	if (branches.get("")?.loading) return;
	withData((b) => b.refetchTop());
}, 15000);

export function handleError(err: unknown, soft = false) {
	if (!(err instanceof ApiError)) return;
	if (err.kind === "http" || (soft && err.code === "unreachable")) return;
	// Offline shows the kept data, which a person without access must not see.
	if (failure.peek()?.kind === "forbidden" && err.kind !== "forbidden") return;
	failure.value = { kind: err.kind, detail: err.message };
}

export const lastKnown = (): TreeNode[] => load<TreeNode[]>("lastKnown", []);

let liveTree = false;

const snap = readSnapshot(sort.peek());
// Empty arrays alone cannot distinguish startup from a known empty inbox.
// Keep the last snapshot visible through background refreshes.
type InitialRead = "pending" | "success" | "error";
export const attentionRead = signal<InitialRead>(snap ? "success" : "pending");
export const recentRead = signal<InitialRead>(snap ? "success" : "pending");
if (snap) {
	hello.value = snap.hello;
	attention.value = snap.attention;
	recent.value = snap.recent;
	for (const n of snap.nodes) putNode(n);
	for (const [id, b] of Object.entries(snap.branches))
		branches.set(id, { ...b, loading: false });
	bumpTree();
}

let snapTimer: ReturnType<typeof setTimeout> | undefined;
effect(() => {
	const h = hello.value;
	const f = failure.value;
	const parts = [attention.value, treeVersion.value];
	if (f?.kind === "forbidden") {
		clearSnapshot();
		return;
	}
	if (!h || filter.value || !liveTree || !parts) return;
	clearTimeout(snapTimer);
	snapTimer = setTimeout(saveSnapshot, 1200);
});

function saveSnapshot() {
	if (Date.now() - lastInteraction < 1000) {
		clearTimeout(snapTimer);
		snapTimer = setTimeout(saveSnapshot, 1000);
		return;
	}
	const h = hello.peek();
	if (!h || filter.peek() || failure.peek()) return;
	const open: Record<string, SnapshotBranch> = {};
	const keep = new Set<string>();
	const take = (id: string) => {
		const b = branches.get(id);
		if (!b || b.loading) return;
		const ids = b.ids.slice(0, 100);
		open[id] = { ids, nextCursor: b.nextCursor, total: b.total };
		for (const i of ids) keep.add(i);
	};
	take("");
	if (!open[""]) return;
	for (const id of [...expanded.peek()].slice(0, 20)) take(id);
	writeSnapshot(
		makeSnapshot({
			sort: sort.peek(),
			hello: h,
			attention: attention.peek(),
			recent: recent.peek(),
			nodes: [...keep].flatMap((id) => nodes.get(id) ?? []),
			branches: open,
		}),
	);
}

export const queryCount = signal<{
	selector: string;
	total: number;
	machines: number;
} | null>(null);
export const agentRows = signal<Map<string, AgentRow>>(new Map());

export function rememberAgent(a: AgentRow) {
	if (agentRows.peek().get(a.id) === a) return;
	const m = new Map(agentRows.peek());
	m.set(a.id, a);
	agentRows.value = m;
}

export const streamId = signal<string | null>(null);

export const builderQuery = signal<string | null>(null);
export const builderResults = signal<Subscription["results"]>(null);

export async function refreshAll() {
	const b = await dataLayer();
	await b.refreshAll();
}

onPeerSession(() => void refreshAll());

export async function boot() {
	const first = api.hello();
	first.catch(() => {});
	const b = await dataLayer();
	await b.restoreReads().catch(() => {});
	b.startBridge(first);
}

let chunkOffline = false;
addEventListener("pulsar:offline", () => {
	chunkOffline = true;
	if (!failure.peek()) failure.value = { kind: "offline" };
});
failure.subscribe(() => {
	if (!failure.peek()) chunkOffline = false;
});

export async function retry() {
	if (!(await reachable())) return;
	if (chunkOffline) return reloadApp();
	failure.value = null;
	await refreshAll();
}

export function findAgent(id: string): AgentRow | null {
	return (
		agentRows.value.get(id) ??
		agentNode(id)?.agent ??
		attention.value.find((a) => a.agent.id === id)?.agent ??
		recent.value.find((a) => a.id === id) ??
		null
	);
}
