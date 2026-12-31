import type { ActingOp } from "../../../src/http/wire/acting.ts";
import { readStorage, removeStorage, writeStorage } from "../base/storage.ts";
import { sentence } from "../base/text.ts";
import {
	type ProveReason,
	proveHuman,
	proven,
	skipProofForSends,
	skippedForSends,
} from "./prove-state.ts";
import { readSseStream } from "./sse.ts";
import { shareToken } from "./token-share.ts";
import {
	type AgentChecklistSummary,
	type AgentModes,
	type AgentRow,
	type AgentSort,
	type AgentsPage,
	type AgentUsage,
	API_BASE,
	API_HEADER,
	type ApiErrorBody,
	type Approval,
	type ApprovalDecision,
	type ApprovalOptions,
	type AttachmentManifest,
	type AttachmentProgress,
	type AttachmentPut,
	type AttachmentUpload,
	type AttentionList,
	type ChangesMode,
	type ChangesSummary,
	type CommandCatalog,
	type ControlResult,
	type DecideRequest,
	type DecideResponse,
	type DiagnosticsReport,
	type DryRun,
	type FacetKey,
	type FacetsResponse,
	type FileContent,
	type FileDiff,
	type FileSearch,
	type FileTree,
	type GitPrDetails,
	type GitPrReview,
	type GitReviewPatch,
	type GitStatus,
	type Hello,
	type InteractionAnswer,
	type IssueDetails,
	type LimitSettings,
	type MachineDiagnostics,
	type Message,
	type Page,
	type PasskeyList,
	type PasskeyRegisterOptions,
	type PasskeyRegisterOptionsRequest,
	type PasskeyRegisterResponse,
	type Priority,
	type PushKey,
	type PushSettings,
	type PushSettingsRequest,
	type PushSubscribeRequest,
	type QueueActResult,
	type QueueList,
	type Receipt,
	type ReceiptsPage,
	type ReconfirmCode,
	type RoomDetail,
	type RoomKind,
	type RoomMessageInfo,
	type RoomRole,
	type RoomSummary,
	type SearchResponse,
	type SendRequest,
	type SendResponse,
	type SendResult,
	type ServerEvent,
	type SessionOptionsResponse,
	type SessionVerifyResponse,
	type StopResult,
	type SubagentList,
	type SubagentRow,
	type Subscription,
	type TerminalMode,
	type TerminalOpenParams,
	type TerminalSessionInfo,
	type TranscriptPage,
	type TreeNode,
	type TreePage,
	type TreeSort,
	type UsageLimits,
	type UsagePeriod,
	type UsagePrice,
	type UsageReport,
	type UserSessionInfo,
	type YoloResult,
} from "./types.ts";

export type FailureKind = "offline" | "daemon-down" | "forbidden" | "http";

export class ApiError extends Error {
	constructor(
		readonly kind: FailureKind,
		readonly status: number,
		readonly body: ApiErrorBody | null,
	) {
		const e = body?.error;
		super(
			e?.message ? sentence(e.message) : (e?.code ?? `${kind} (${status})`),
		);
	}
	get code(): string | undefined {
		return this.body?.error?.code;
	}
}

export function errorText(
	err: unknown,
	fallback = "Something went wrong.",
): string {
	return err instanceof ApiError
		? err.message
		: err instanceof Error && err.message
			? err.message
			: fallback;
}

function query(params: Record<string, string | number | null | undefined>) {
	const q = new URLSearchParams();
	for (const [k, v] of Object.entries(params))
		if (v !== undefined && v !== null && v !== "") q.set(k, String(v));
	const s = q.toString();
	return s ? `?${s}` : "";
}

const TOKEN_KEY = "pulsar.session";
let persist = false;

export function installedApp(
	w: {
		matchMedia?: (q: string) => { matches: boolean };
		navigator?: { standalone?: boolean };
	} = globalThis as never,
): boolean {
	return (
		w.matchMedia?.("(display-mode: standalone)").matches === true ||
		w.navigator?.standalone === true
	);
}

export function mobilePlatform(
	nav:
		| { userAgent: string; maxTouchPoints?: number }
		| undefined = globalThis.navigator,
): boolean {
	if (!nav) return false;
	const ua = nav.userAgent;
	return (
		/\b(iPhone|iPad|iPod|Android)\b/.test(ua) ||
		(/\bMacintosh\b/.test(ua) && (nav.maxTouchPoints ?? 0) > 1)
	);
}

function mayPersist(): boolean {
	try {
		return mobilePlatform() && installedApp();
	} catch {
		return false;
	}
}

let sessionToken: string | null = (() => {
	if (!mayPersist()) {
		removeStorage(TOKEN_KEY);
		return null;
	}
	return readStorage(TOKEN_KEY);
})();
proven.value = Boolean(sessionToken);

function holdToken(token: string | null) {
	sessionToken = token;
	proven.value = Boolean(token);
	writeStorage(TOKEN_KEY, token && persist ? token : null);
}

const peerListeners = new Set<() => void>();
export function onPeerSession(fn: () => void): () => void {
	peerListeners.add(fn);
	return () => peerListeners.delete(fn);
}

const shared = shareToken({
	get: () => sessionToken,
	adopt: (token) => {
		holdToken(token);
		for (const fn of peerListeners) fn();
	},
});

export function setSessionToken(token: string | null) {
	const prev = sessionToken;
	holdToken(token);
	if (token !== prev) shared.announce(token, prev);
}

export async function sessionReady(): Promise<void> {
	if (!sessionToken) await shared.ready;
}

export function setSessionPersist(v: boolean) {
	v = v && mayPersist();
	persist = v;
	if (!v) removeStorage(TOKEN_KEY);
	else if (sessionToken) writeStorage(TOKEN_KEY, sessionToken);
}

//@ skip
const helloToken = new WeakMap<Hello, string | null>();
export function dropStaleSession(h: Hello) {
	if (!h.session && sessionToken && helloToken.get(h) === sessionToken)
		setSessionToken(null);
}

export const hasSessionToken = () => Boolean(sessionToken);

export function authHeaders(
	extra?: Record<string, string>,
): Record<string, string> {
	return {
		[API_HEADER]: "1",
		...(sessionToken ? { Authorization: `Bearer ${sessionToken}` } : {}),
		...extra,
	};
}

export function retryAfterMs(
	res: { headers: Headers },
	fallback: number,
	cap = 15_000,
) {
	const v = Number(res.headers.get("retry-after"));
	return Number.isFinite(v) && v > 0 ? Math.min(v * 1000, cap) : fallback;
}

const IDENTITY_RETRIES = 3;
const sleep = (ms: number, signal?: AbortSignal) =>
	new Promise<void>((resolve, reject) => {
		const t = setTimeout(resolve, ms);
		signal?.addEventListener("abort", () => {
			clearTimeout(t);
			reject(new DOMException("aborted", "AbortError"));
		});
	});

//@ verify
//@ ensures \result === "daemon-down" ==> status === 502 || status === 503 || status === 504
//@ ensures status === 502 || status === 504 ==> \result === "daemon-down"
//@ ensures \result === "forbidden" ==> status === 403
export function failureKind(
	status: number,
	body: ApiErrorBody | null,
): FailureKind {
	const code = body?.error?.code;
	if (status === 503 && code === "identity_unavailable") return "http";
	if (status === 502 || status === 503 || status === 504) return "daemon-down";
	if (status === 403)
		return !code || code === "not_owner" ? "forbidden" : "http";
	return "http";
}

const PRELOAD_MS = 10_000;
type Preloaded = {
	res: Promise<Response | null>;
	at: number;
	token: string | null;
};

export function takePreload(
	path: string,
	token: string | null,
	now = Date.now(),
): Promise<Response | null> | null {
	const pending = (globalThis as { __pulsarPreload?: Map<string, Preloaded> })
		.__pulsarPreload;
	const p = pending?.get(path);
	if (!p) return null;
	pending!.delete(path);
	return p.token === token && now - p.at < PRELOAD_MS ? p.res : null;
}

export const DEFAULT_REQUEST_TIMEOUT_MS = 25_000;

export async function request<T>(
	path: string,
	init: { method?: string; body?: unknown; signal?: AbortSignal } = {},
): Promise<T> {
	const useDefaultTimeout =
		!init.signal &&
		path !== "/hello" &&
		typeof AbortSignal !== "undefined" &&
		typeof AbortSignal.timeout === "function";
	for (let attempt = 0; ; attempt++) {
		let res: Response;
		const preloaded =
			attempt === 0 && !init.method && init.body === undefined && !init.signal
				? takePreload(path.replace(/\?stream=[^&]*$/, ""), sessionToken)
				: null;
		const signal =
			init.signal ??
			(useDefaultTimeout
				? AbortSignal.timeout(DEFAULT_REQUEST_TIMEOUT_MS)
				: undefined);
		try {
			const hit = preloaded ? await preloaded : null;
			res =
				hit ??
				(await fetch(API_BASE + path, {
					method: init.method ?? "GET",
					headers: authHeaders(
						init.body !== undefined
							? { "Content-Type": "application/json" }
							: undefined,
					),
					body: init.body !== undefined ? JSON.stringify(init.body) : undefined,
					credentials: "omit",
					cache: "no-store",
					signal,
				}));
		} catch (err) {
			const name = (err as Error).name;
			if (init.signal && name === "AbortError") throw err;
			if (
				useDefaultTimeout &&
				(name === "TimeoutError" || name === "AbortError")
			)
				throw new ApiError("offline", 0, null);
			if (name === "AbortError") throw err;
			throw new ApiError("offline", 0, null);
		}
		if (res.ok) return (await res.json()) as T;
		let body: ApiErrorBody | null = null;
		try {
			body = (await res.json()) as ApiErrorBody;
		} catch {}
		if (
			res.status === 503 &&
			body?.error?.code === "identity_unavailable" &&
			attempt < IDENTITY_RETRIES
		) {
			await sleep(retryAfterMs(res, 500 * 2 ** attempt, 5000), init.signal);
			continue;
		}
		throw new ApiError(failureKind(res.status, body), res.status, body);
	}
}

/** How long the app waits for `/hello`. Longer than the identity retries. */
export const HELLO_TIMEOUT_MS = 20_000;

/** `run`, or an `ApiError` of kind "daemon-down" when it takes over `ms`. */
export function orUnreachable<T>(run: Promise<T>, ms: number): Promise<T> {
	let timer: ReturnType<typeof setTimeout> | undefined;
	const late = new Promise<never>((_, reject) => {
		timer = setTimeout(() => reject(new ApiError("daemon-down", 0, null)), ms);
	});
	run.catch(() => {});
	return Promise.race([run, late]).finally(() => clearTimeout(timer));
}

export const post = <T>(path: string, body?: unknown) =>
	request<T>(path, { method: "POST", body });
export const put = <T>(path: string, body?: unknown) =>
	request<T>(path, { method: "PUT", body });
export const del = <T>(path: string) => request<T>(path, { method: "DELETE" });

const enc = encodeURIComponent;
const ap = (id: string, sub = "") => `/agents/${enc(id)}${sub}`;
const rp = (slug: string, sub = "") => `/rooms/${enc(slug)}${sub}`;
const isRemoteAgent = (id: string) => !!id.split("/sub:", 1)[0]?.includes("/");
const ctrl = (op: ActingOp, agentId: string, sub: string, params: object) =>
	api.actPost<ControlResult>(op, { agent: agentId }, ap(agentId, sub), params, {
		reason: "control",
	});

let sharedAccess = false;
const REMOTE_PASSKEY_MSG =
	"Open Pulsar on the other machine and confirm it's you to register this device.";

type RoomCreateMsgRes = {
	room: RoomSummary;
	roomMessage: RoomMessageInfo;
	receipts: Receipt[];
};

export const api = {
	// Without a signal, a `/hello` that gets no answer fails as "cannot reach
	// Pulsar" after `timeoutMs`, so the app shows the failure screen with "Try
	// again" and not an endless loading state. No signal goes to `request`
	// here: one would turn off the preloaded first `/hello`.
	hello: async (signal?: AbortSignal, timeoutMs = HELLO_TIMEOUT_MS) => {
		const sent = sessionToken;
		const load = request<Hello>("/hello", { signal });
		const h = await (signal ? load : orUnreachable(load, timeoutMs));
		sharedAccess = !!h.sharedAccess;
		helloToken.set(h, sent);
		return h;
	},
	tree: (p: {
		group: "machines" | "projects";
		filter?: string;
		sort?: TreeSort;
		cursor?: string | null;
		limit?: number;
		expand?: string | null;
	}) => request<TreePage>(`/tree${query(p)}`),
	children: (
		nodeId: string,
		p: {
			cursor?: string | null;
			filter?: string;
			sort?: TreeSort;
			limit?: number;
		},
	) => request<Page<TreeNode>>(`/tree/${enc(nodeId)}/children${query(p)}`),
	attention: () => request<AttentionList>("/attention"),
	recent: () => request<{ items: AgentRow[] }>("/recent"),
	tasks: () => request<{ items: AgentChecklistSummary[] }>("/tasks"),
	agent: (id: string) => request<AgentRow>(ap(id)),
	subagents: (agentId: string, includeOlder = false) =>
		request<SubagentList>(
			ap(agentId, `/subagents${includeOlder ? "?includeOlder=1" : ""}`),
		),
	subagent: (id: string) => request<SubagentRow>(`/subagents/${enc(id)}`),
	agents: (
		p: {
			selector?: string;
			sort?: AgentSort;
			cursor?: string | null;
			limit?: number;
			archived?: "exclude" | "include" | "only";
		},
		signal?: AbortSignal,
	) => request<AgentsPage>(`/agents${query(p)}`, { signal }),
	facets: (
		p: { selector: string; facet: FacetKey; q?: string; top?: number },
		signal?: AbortSignal,
	) =>
		request<Extract<FacetsResponse, { facet: FacetKey }>>(
			`/facets${query(p)}`,
			{ signal },
		),
	search: (q: string, signal?: AbortSignal) =>
		request<SearchResponse>(`/search${query({ q })}`, { signal }),
	send: async (
		body: SendRequest,
		dispatch?: (post: () => Promise<SendResult>) => Promise<SendResult>,
	): Promise<SendResult> => {
		try {
			const prove = async () => {
				const r = await proveHuman("send", { allowSkip: !sharedAccess });
				if (r === "cancelled") throw new SendCancelled();
				if (r === "skipped") skipProofForSends();
			};
			const submit = async () =>
				normalizeSend(
					await request<SendResponse>("/send", {
						method: "POST",
						body,
						signal: dispatch ? AbortSignal.timeout(20_000) : undefined,
					}),
				);
			const postSend = () => (dispatch ? dispatch(submit) : submit());
			if (!body.dryRun && !sessionToken) await sessionReady();
			if (
				!body.dryRun &&
				!sessionToken &&
				(sharedAccess || !skippedForSends.peek())
			)
				await prove();
			try {
				return await postSend();
			} catch (e) {
				if (!(e instanceof ApiError) || e.code !== "session_required") throw e;
				setSessionToken(null);
				await prove();
				return await postSend();
			}
		} catch (err) {
			if (
				err instanceof ApiError &&
				err.status === 409 &&
				(err.code === "confirm" ||
					err.code === "drift" ||
					err.code === "stale_token")
			)
				return {
					...normalizeSend(err.body as unknown as DryRun),
					drift: true,
					reconfirm: err.code as ReconfirmCode,
				};
			throw err;
		}
	},
	queue: (agentId: string) => request<QueueList>(ap(agentId, "/queue")),
	queueAct: (
		agentId: string,
		messageId: string,
		action: "withdraw" | "promote" | "edit",
		extra: { body?: string; assertion?: unknown } = {},
	) =>
		post<QueueActResult>(
			ap(agentId, `/queue/${enc(messageId)}/${action}`),
			extra,
		),
	receipts: (messageId: string, cursor?: string | null) =>
		request<ReceiptsPage>(
			`/messages/${enc(messageId)}/receipts${query({ cursor })}`,
		),
	transcript: (
		agentId: string,
		cursor?: string | null,
		stream?: string | null,
		signal?: AbortSignal,
	) =>
		request<TranscriptPage>(
			ap(agentId, `/transcript${query({ cursor, stream })}`),
			{ signal },
		),
	changes: (agentId: string, mode: ChangesMode, cursor?: string) =>
		request<ChangesSummary>(ap(agentId, `/changes${query({ mode, cursor })}`)),
	usage: (p: { period: UsagePeriod; tz: number }) =>
		request<UsageReport>(`/usage${query({ period: p.period, tz: p.tz })}`),
	agentUsage: (agentId: string) => request<AgentUsage>(ap(agentId, "/usage")),
	diagnostics: () => request<DiagnosticsReport>("/diagnostics"),
	machineDiagnostics: (machineId: string, refresh = false) =>
		request<MachineDiagnostics>(
			`/diagnostics/${enc(machineId)}${query({ refresh: refresh ? 1 : null })}`,
		),
	usageLimits: () => request<UsageLimits>("/usage/limits"),
	setUsageLimits: (change: Partial<LimitSettings>) =>
		put<UsageLimits>("/usage/limits", change),
	setUsagePrice: (
		model: string,
		price: Omit<UsagePrice, "model" | "source"> | null,
	) => put<{ prices: UsagePrice[] }>("/usage/prices", { model, price }),
	changeFile: (
		agentId: string,
		mode: ChangesMode,
		path: string,
		cursor?: string,
	) =>
		request<FileDiff>(
			ap(agentId, `/changes/file${query({ mode, path, cursor })}`),
		),
	gitStatus: (agentId: string) =>
		request<GitStatus>(ap(agentId, "/git/status")),
	gitReview: (agentId: string) =>
		request<GitPrReview>(ap(agentId, "/git/review")),
	gitReviewFile: (agentId: string, path: string) =>
		request<GitReviewPatch>(ap(agentId, `/git/review/file${query({ path })}`)),
	gitPr: (agentId: string) => request<GitPrDetails>(ap(agentId, "/git/pr")),
	issue: (agentId: string) => request<IssueDetails>(ap(agentId, "/issue")),
	gitAct: <T>(
		agentId: string,
		what:
			| "commit"
			| "push"
			| "pr"
			| "comment"
			| "reply"
			| "resolve"
			| "review"
			| "merge",
		params: object,
	) =>
		api.actPost<T>(
			`git.${what}`,
			{ agent: agentId },
			ap(agentId, `/git/${what}`),
			params,
		),
	attachments: (
		agentId: string,
		manifest: AttachmentManifest,
		assertion?: unknown,
	) =>
		post<AttachmentUpload>(ap(agentId, "/attachments"), {
			manifest,
			...(assertion !== undefined ? { assertion } : {}),
		}),
	modes: (agentId: string, signal?: AbortSignal) =>
		request<AgentModes>(ap(agentId, "/modes"), { signal }),
	implementCodexPlan: (agentId: string, planId: string) =>
		ctrl("agents.plan", agentId, "/controls/plan", { planId }),
	commands: (agentId: string, signal?: AbortSignal) =>
		request<CommandCatalog>(ap(agentId, "/commands"), { signal }),
	setMode: (agentId: string, mode: string) =>
		ctrl("agents.mode", agentId, "/mode", { mode }),
	setYolo: (agentId: string, enabled: boolean, native = false) =>
		!enabled && !native && !agentId.includes("/")
			? post<YoloResult>(ap(agentId, "/yolo"), { enabled: false })
			: api.actPost<YoloResult>(
					"agents.yolo",
					{ agent: agentId },
					ap(agentId, "/yolo"),
					{ enabled },
					{ reason: "control" },
				),
	runCommand: (agentId: string, line: string) =>
		ctrl("agents.command", agentId, "/command", { line }),
	files: (agentId: string, q: string, signal?: AbortSignal) =>
		request<FileSearch>(ap(agentId, `/files${query({ q })}`), { signal }),
	fileTree: (agentId: string, path: string, signal?: AbortSignal) =>
		request<FileTree>(
			ap(agentId, `/files/tree${query({ path: path || null })}`),
			{ signal },
		),
	fileContent: (
		agentId: string,
		path: string,
		signal?: AbortSignal,
		reveal = false,
	) =>
		request<FileContent>(
			ap(
				agentId,
				`/files/content${query({ path, reveal: reveal ? 1 : null })}`,
			),
			{ signal },
		),
	fileRawUrl: (agentId: string, path: string, download = false) =>
		`${API_BASE}${ap(
			agentId,
			`/files/content${query({ path, raw: 1, download: download ? 1 : null })}`,
		)}`,
	fileImage: async (agentId: string, path: string, signal?: AbortSignal) => {
		const res = await fetch(
			`${API_BASE}${ap(agentId, `/files/content${query({ path, raw: 1 })}`)}`,
			{
				headers: authHeaders(),
				credentials: "omit",
				cache: "no-store",
				signal,
			},
		);
		if (!res.ok)
			throw new ApiError(failureKind(res.status, null), res.status, null);
		return res.blob();
	},
	stop: async (agentId: string) => {
		if (!isRemoteAgent(agentId))
			return withSession(
				() => post<StopResult>(ap(agentId, "/stop"), {}),
				"stop",
			);
		const assertion = await authenticatePasskey(
			ap(agentId, "/stop/options"),
			{},
			"Open Pulsar on the agent's machine and confirm it's you to register this device.",
		);
		return post<StopResult>(ap(agentId, "/stop"), { assertion });
	},
	acting: async <T>(
		op: ActingOp,
		target: { agent?: string; machine?: string },
		params: unknown,
		send: (assertion?: unknown) => Promise<T>,
		reason: ProveReason = "act",
	): Promise<T> => {
		const remote = target.agent
			? isRemoteAgent(target.agent)
			: !!target.machine;
		if (!remote) return withSession(() => send(), reason);
		return send(
			await authenticatePasskey(
				"/acting/options",
				{ op, ...target, params },
				REMOTE_PASSKEY_MSG,
			),
		);
	},
	actPost: <T>(
		op: ActingOp,
		target: { agent?: string; machine?: string },
		path: string,
		params: object,
		opts?: {
			method?: "POST" | "PUT" | "DELETE";
			body?: object;
			reason?: ProveReason;
			beforeSend?: () => void;
		},
	): Promise<T> =>
		api.acting<T>(
			op,
			target,
			params,
			(assertion) => {
				opts?.beforeSend?.();
				const base = opts?.body ?? params;
				return request<T>(path, {
					method: opts?.method ?? "POST",
					body: assertion === undefined ? base : { ...base, assertion },
				});
			},
			opts?.reason,
		),
	approval: (requestId: string) =>
		request<Approval>(`/approvals/${enc(requestId)}`),
	approvalOptions: (
		requestId: string,
		decision: ApprovalDecision,
		note?: string,
		answer?: InteractionAnswer,
	) =>
		post<ApprovalOptions>(`/approvals/${enc(requestId)}/options`, {
			decision,
			...(note ? { note } : {}),
			...(answer ? { answer } : {}),
		}),
	decide: (requestId: string, body: DecideRequest) =>
		post<DecideResponse>(`/approvals/${enc(requestId)}/decide`, body),
	passkeyRegisterOptions: (body: PasskeyRegisterOptionsRequest) =>
		post<PasskeyRegisterOptions>("/passkeys/register/options", body),
	passkeys: () => request<PasskeyList>("/passkeys"),
	removePasskey: (id: string) =>
		withSession(
			() => post<{ ok: boolean }>(`/passkeys/${enc(id)}/remove`, {}),
			"remove",
		),
	sessionOptions: (device: string) =>
		post<SessionOptionsResponse>("/session/options", { device }),
	sessionVerify: (requestId: string, assertion: unknown) =>
		post<SessionVerifyResponse>("/session/verify", { requestId, assertion }),
	sessions: () => request<{ sessions: UserSessionInfo[] }>("/sessions"),
	revokeSession: (id: string) =>
		post<{ ok: boolean }>(`/sessions/${enc(id)}/revoke`, {}),
	pushKey: () => request<PushKey>("/push/key"),
	pushSubscribe: (sub: PushSubscribeRequest) =>
		withSession(
			() => post<{ ok: boolean }>("/push/subscribe", sub),
			"notifications",
		),
	pushSettings: (body: PushSettingsRequest) =>
		post<PushSettings>("/push/settings", body),
	pushUnsubscribe: (endpoint: string) =>
		withSession(
			() => post<{ ok: boolean }>("/push/unsubscribe", { endpoint }),
			"notifications",
		),
	passkeyRegisterVerify: (response: Record<string, unknown>) =>
		post<PasskeyRegisterResponse>("/passkeys/register/verify", { response }),
	subscribe: (streamId: string, sub: Subscription) =>
		put<{ ok: boolean }>(`/subscriptions/${enc(streamId)}?ifOpen=1`, sub),
	openTerminal: (agentId: string, params: TerminalOpenParams = {}) =>
		api.actPost<{ terminal: TerminalSessionInfo }>(
			"terminal.open",
			{ agent: agentId },
			ap(agentId, "/terminals"),
			{
				mode: (params.mode ?? "shell") as TerminalMode,
				...(params.expectedPid !== undefined && {
					expectedPid: params.expectedPid,
				}),
				cols: params.cols ?? 80,
				rows: params.rows ?? 24,
			},
		),
	terminals: () => request<{ items: TerminalSessionInfo[] }>("/terminals"),
	terminalInput: (termId: string, data: string) =>
		post<{ ok: boolean }>(`/terminals/${enc(termId)}/input`, { data }),
	terminalResize: (termId: string, cols: number, rows: number) =>
		post<{ ok: boolean }>(`/terminals/${enc(termId)}/resize`, { cols, rows }),
	closeTerminal: (termId: string) =>
		del<{ ok: boolean }>(`/terminals/${enc(termId)}`),
	rooms: (archived = false) =>
		request<{ items: RoomSummary[] }>(
			`/rooms${query({ archived: archived ? "1" : null })}`,
		),
	room: (slug: string, opts?: { sinceSeq?: number; limit?: number }) =>
		request<RoomDetail>(`${rp(slug)}${query(opts ?? {})}`),
	createRoom: (body: {
		createOnly?: boolean;
		slug: string;
		title?: string;
		goal?: string | null;
		kind?: RoomKind;
		members?: string[];
	}) => post<{ room: RoomSummary }>("/rooms", body),
	postRoomMessage: (
		slug: string,
		body: {
			body: string;
			title?: string;
			goal?: string | null;
			kind?: RoomKind;
			members?: string[];
			priority?: Priority;
			pinned?: boolean;
			replyTo?: string | null;
		},
	) =>
		post<{
			message: Message;
			roomMessage: RoomMessageInfo;
			receipts: Receipt[];
		}>(rp(slug, "/messages"), body),
	addRoomMember: (slug: string, member: string, role?: RoomRole) =>
		post<{ room: RoomSummary }>(rp(slug, "/members"), { member, role }),
	removeRoomMember: (slug: string, memberId: string) =>
		del<{ room: RoomSummary }>(rp(slug, `/members/${enc(memberId)}`)),
	pinRoomMessage: (slug: string, msgId: string, pinned: boolean) =>
		post<{ roomMessage: RoomMessageInfo }>(
			rp(slug, `/messages/${enc(msgId)}/pin`),
			{ pinned },
		),
	archiveRoom: (slug: string, archived = true) =>
		post<{ room: RoomSummary }>(rp(slug, "/archive"), { archived }),
	startCommittee: (body: {
		topic: string;
		slug?: string;
		title?: string;
		agentIds?: string[];
	}) => post<RoomCreateMsgRes>("/rooms/committee", body),
	startAdvisor: (body: {
		question: string;
		targetAgentId?: string;
		advisorId?: string;
		slug?: string;
		title?: string;
	}) => post<RoomCreateMsgRes>("/rooms/advisor", body),
};

export async function ensureSession(
	reason: ProveReason = "manual",
): Promise<true> {
	await sessionReady();
	if (sessionToken) return true;
	const r = await proveHuman(reason);
	if (r !== "proven" || !sessionToken) throw new ProveCancelled();
	return true;
}

export class ProveCancelled extends Error {
	constructor() {
		super("Not confirmed: nothing was done.");
		this.name = "ProveCancelled";
	}
}
export class SendCancelled extends ProveCancelled {}
export type { ActingOp };

async function authenticatePasskey(
	optionsPath: string,
	body: unknown,
	noPasskeyMessage: string,
) {
	let options: unknown;
	try {
		options = await post<unknown>(optionsPath, body);
	} catch (e) {
		if (e instanceof ApiError && e.code === "no_passkey")
			throw new Error(noPasskeyMessage);
		throw e;
	}
	const { startAuthentication } = await import("@simplewebauthn/browser");
	return startAuthentication({
		optionsJSON: options as Parameters<
			typeof startAuthentication
		>[0]["optionsJSON"],
	});
}

const attachmentPath = (agentId: string, upload: string, index: number) =>
	ap(agentId, `/attachments/${enc(upload)}/${index}`);

export function attachmentProgress(
	agentId: string,
	upload: string,
	index: number,
	signal?: AbortSignal,
) {
	return request<AttachmentProgress>(attachmentPath(agentId, upload, index), {
		signal,
	});
}

export function uploadAttachment(
	agentId: string,
	upload: string,
	index: number,
	file: Blob,
	onProgress?: (fraction: number) => void,
	signal?: AbortSignal,
	offset?: number,
): Promise<AttachmentPut> {
	return new Promise((resolve, reject) => {
		const xhr = new XMLHttpRequest();
		if (signal?.aborted) return reject(signal.reason);
		xhr.open("PUT", API_BASE + attachmentPath(agentId, upload, index));
		xhr.setRequestHeader(API_HEADER, "1");
		if (sessionToken)
			xhr.setRequestHeader("Authorization", `Bearer ${sessionToken}`);
		xhr.setRequestHeader("Content-Type", "application/octet-stream");
		if (offset !== undefined)
			xhr.setRequestHeader("Upload-Offset", String(offset));
		xhr.upload.onprogress = (e) =>
			e.lengthComputable &&
			onProgress?.(Math.min(1, (e.loaded + (offset ?? 0)) / file.size));
		xhr.onload = () => {
			let body: unknown = null;
			try {
				body = JSON.parse(xhr.responseText);
			} catch {}
			if (xhr.status >= 200 && xhr.status < 300) resolve(body as AttachmentPut);
			else
				reject(
					new ApiError(
						failureKind(xhr.status, body as ApiErrorBody | null),
						xhr.status,
						body as ApiErrorBody | null,
					),
				);
		};
		xhr.onerror = () => reject(new ApiError("offline", 0, null));
		xhr.onabort = () => reject(new DOMException("aborted", "AbortError"));
		const abort = () => xhr.abort();
		xhr.onloadend = () => signal?.removeEventListener("abort", abort);
		signal?.addEventListener("abort", abort, { once: true });
		xhr.send(offset === undefined ? file : file.slice(offset));
	});
}

export async function withSession<T>(
	fn: () => Promise<T>,
	reason: ProveReason = "manual",
): Promise<T> {
	await ensureSession(reason);
	try {
		return await fn();
	} catch (e) {
		if (!(e instanceof ApiError) || e.code !== "session_required") throw e;
		setSessionToken(null);
		await ensureSession(reason);
		return fn();
	}
}

let lastId: string | null = null;
export const EVENTS_STALL_MS = 45_000;

export function openEvents(
	handlers: {
		onEvent: (e: ServerEvent) => void;
		onState: (state: "open" | "retrying" | "closed") => void;
	},
	stallMs = EVENTS_STALL_MS,
): { close: () => void; nudge: () => void; lastHeardAt: () => number } {
	let ctrl: AbortController | null = null;
	let closed = false;
	let retry = 1000;
	let timer: ReturnType<typeof setTimeout> | undefined;
	let watchdog: ReturnType<typeof setTimeout> | undefined;
	let gen = 0;
	let lastHeard = Date.now();
	const later = () => {
		handlers.onState("retrying");
		clearTimeout(timer);
		timer = setTimeout(connect, retry);
		retry = Math.min(retry * 2, 15000);
	};
	const connect = async () => {
		if (closed) return;
		const myGen = ++gen;
		const myCtrl = new AbortController();
		ctrl = myCtrl;
		const live = () => !closed && myGen === gen;
		const heard = () => {
			if (!live()) return;
			lastHeard = Date.now();
			clearTimeout(watchdog);
			watchdog = setTimeout(() => {
				if (!live()) return;
				// The aborted read must not schedule a second retry.
				gen++;
				myCtrl.abort();
				later();
			}, stallMs);
		};
		heard();
		try {
			const res = await fetch(`${API_BASE}/events`, {
				headers: {
					[API_HEADER]: "1",
					Accept: "text/event-stream",
					...(lastId ? { "Last-Event-ID": lastId } : {}),
				},
				credentials: "omit",
				cache: "no-store",
				signal: myCtrl.signal,
			});
			if (!live()) return;
			if (!res.ok || !res.body) {
				if (res.status === 503) retry = retryAfterMs(res, retry);
				throw new Error(`events ${res.status}`);
			}
			handlers.onState("open");
			retry = 1000;
			heard();
			await readSseStream(res.body, {
				signal: myCtrl.signal,
				shouldStop: () => !live() || myCtrl.signal.aborted,
				onChunk: heard,
				onFrame: ({ id, event, data }) => {
					if (!live()) return;
					if (id) lastId = id;
					try {
						handlers.onEvent({
							type: event,
							data: JSON.parse(data),
						} as ServerEvent);
					} catch {}
				},
			});
		} catch {
			if (!live()) return;
		} finally {
			if (myGen === gen) clearTimeout(watchdog);
		}
		if (live()) later();
	};
	void connect();
	return {
		close() {
			closed = true;
			gen++;
			clearTimeout(timer);
			clearTimeout(watchdog);
			ctrl?.abort();
			handlers.onState("closed");
		},
		nudge() {
			if (closed) return;
			clearTimeout(timer);
			clearTimeout(watchdog);
			retry = 1000;
			const prev = ctrl;
			void connect();
			prev?.abort();
		},
		lastHeardAt: () => lastHeard,
	};
}

export function normalizeSend(r: SendResponse): SendResult {
	if (r.dryRun)
		return {
			total: r.count,
			machines: r.machines,
			breakdown: r.breakdown,
			counts: r.totals,
			resolveToken: r.resolveToken,
			preview: r.preview,
		};
	const machines = new Map<
		string,
		{ machineId: string; machine: string; count: number }
	>();
	for (const rc of r.receipts) {
		const m = machines.get(rc.machineId);
		if (m) m.count++;
		else
			machines.set(rc.machineId, {
				machineId: rc.machineId,
				machine: rc.machine,
				count: 1,
			});
	}
	return {
		messageId: r.message.id,
		total: r.count,
		machines: machines.size,
		breakdown: [...machines.values()],
		counts: r.totals,
	};
}
