import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { join, resolve } from "node:path";
import type { Context } from "hono";
import type { ClientErrorReport } from "../../src/diagnostics/client-errors.ts";
import { ClientErrors } from "../../src/diagnostics/client-errors.ts";
import type { Feature, SendDone, Wake } from "../../src/http/wire.ts";
import { actDigest } from "../../src/service/acting.ts";
import type { Principal } from "../../src/service/caller.ts";
import { MemoryPasskeyStore, Passkeys } from "../../src/service/passkeys.ts";
import { splitAddress } from "../../src/service/pool.ts";
import { UserSessions } from "../../src/service/user-sessions.ts";
import { agentById, agents, type MockAgent, rng } from "./data.ts";

export const HARNESS_NAMES: Record<string, string> = {
	claude: "Claude Code",
	codex: "Codex",
	opencode: "OpenCode",
};
export const PORT = Number(process.env.PULSAR_MOCK_PORT ?? 47337);
export const STATIC = resolve(import.meta.dir, "../../dist/web");
export const LIVE = process.env.PULSAR_MOCK_LIVE !== "0";
export const STREAM = process.env.PULSAR_MOCK_STREAM !== "0";
export const STEADY = process.env.PULSAR_MOCK_STEADY === "1";
export const CSP =
	process.env.PULSAR_MOCK_CSP ??
	"default-src 'self'; script-src 'self'; img-src 'self' data: blob:; frame-src 'self' blob:; frame-ancestors 'self'; base-uri 'none'; form-action 'none'; object-src 'none'";

export const mockRead = new Map<string, number>();
export const turnRefs = new Map<string, string>();
export const conversationTitles = new Map<string, string | null>();
export const fileEdits = new Map<string, string>();
export const transcriptHolds = new Map<
	string,
	"not_found" | "no_session" | "unsupported"
>();
export const transcriptQuiet = new Set<string>();
export const transcriptFrames = new Map<string, number>();

const BASE_FEATURES =
	"catch-up tree facets send events transcripts receipts stop approvals push usage attachments launch git issues search search-saved prreview diagnostics rooms lanes hitl guardrails";
export const FEATURES: Feature[] = [
	...new Set<Feature>([
		...(BASE_FEATURES.split(" ") as Feature[]),
		...((process.env.PULSAR_MOCK_FEATURES ?? "")
			.split(",")
			.map((f) => f.trim())
			.filter(Boolean) as Feature[]),
	]),
];
export const has = (f: Feature) => FEATURES.includes(f);

export function canStop(a: { id: string; harness: string; status: string }) {
	if (!has("stop") || a.status === "offline") return false;
	if (a.harness !== "claude") return true;
	let h = 0;
	for (const ch of a.id) h = (h + ch.charCodeAt(0)) % 997;
	return h % 2 === 0;
}

export const LOCAL = "studio";
export const LOGIN = "you@example.com";
export const CONFIRM_ABOVE = 25;
export const MAX_DRIFT = 0.05;
export const TOKEN_MS = 10 * 60_000;
export const WAKES: Wake[] = [
	"wakes",
	"inbox-only",
	"held",
	"refuses",
	"queued",
];
export const rand = rng(77);

export class ApiError extends Error {
	constructor(
		readonly status: number,
		readonly code: string,
		message: string,
		readonly extra: Record<string, unknown> = {},
	) {
		super(message);
	}
}
export const err = (
	status: number,
	code: string,
	m: string,
	extra: Record<string, unknown> = {},
) => new ApiError(status, code, m, extra);
export const badRequest = (m: string) => err(400, "bad_request", m);
export const notFound = (m: string) => err(404, "not_found", m);
export const address = (a: MockAgent) => `${a.machineId}/${a.id}`;
export const sha256 = (text: string) =>
	createHash("sha256").update(text, "utf8").digest("hex");
export const json = (data: unknown, status = 200) =>
	new Response(JSON.stringify(data), {
		status,
		headers: { "Content-Type": "application/json" },
	});
export const apiError = (e: ApiError) =>
	json({ error: { code: e.code, message: e.message }, ...e.extra }, e.status);

export async function jsonBody(req: Request): Promise<unknown> {
	try {
		return await req.json();
	} catch {
		throw badRequest("the body must be JSON");
	}
}
export const optBody = (req: Request) =>
	jsonBody(req).catch(() => ({})) as Promise<Record<string, unknown>>;

export function agentOr404(id: string) {
	const a = agentById.get(id);
	if (!a) throw notFound(`no agent ${id}`);
	return a;
}
export function agentByNameOr404(name: string) {
	const named = agents.filter((x) => x.name === name);
	const a = named.find((x) => x.fixed) ?? named[0];
	if (!a) throw notFound(`no agent ${name}`);
	return a;
}

export const passkeys = new Passkeys(new MemoryPasskeyStore());
export const sessionMeta = new Map<string, string>();
export const userSessions = new UserSessions({
	passkeys,
	store: {
		metaByPrefix: (p) =>
			[...sessionMeta]
				.filter(([k]) => k.startsWith(p))
				.map(([key, value]) => ({ key, value })),
		metaSet: (k, v) => {
			sessionMeta.set(k, v);
		},
		metaDelete: (k) => {
			sessionMeta.delete(k);
		},
	},
});

export const rpOf = (req: Request) => {
	const u = new URL(req.url);
	return { rpId: u.hostname, origins: [u.origin] };
};
type MockDevice = Extract<Principal, { kind: "human" }> & {
	nodeId: string;
	pulsarNode: boolean;
};
export function deviceOf(req: Request): MockDevice {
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
export function sessionOf(req: Request) {
	const token = /^Bearer\s+(\S+)$/i.exec(
		req.headers.get("authorization") ?? "",
	)?.[1];
	return token ? userSessions.check(token, LOGIN, deviceOf(req).nodeId) : null;
}
export function requireSession(req: Request) {
	if (!sessionOf(req))
		throw err(
			401,
			"session_required",
			"prove you're human first (Prove Human, Face ID / Touch ID)",
		);
}
export const actTarget = (t: { agent?: string }) =>
	t.agent ? t.agent.slice(t.agent.indexOf("/") + 1) : "machine:";

export type RequireActing = typeof requireActing;
export async function requireActing(
	req: Request,
	op: string,
	target: { agent?: string; machine?: string },
	params: unknown,
	assertion: unknown,
) {
	const remote = target.agent ? !!splitAddress(target.agent) : !!target.machine;
	if (!remote) return requireSession(req);
	if (assertion === undefined)
		throw err(
			401,
			"session_required",
			"this action on another machine needs Face ID / Touch ID for that action",
		);
	await passkeys.verifyAct(
		LOGIN,
		rpOf(req),
		{ op, target: actTarget(target), digest: actDigest(params) },
		assertion,
	);
}

export async function actingBody<T extends object = Record<string, unknown>>(
	req: Request,
	op: string,
	target: { agent?: string; machine?: string },
	requireFn: RequireActing = requireActing,
	opts?: { allowEmpty?: boolean; params?: (raw: T) => unknown },
): Promise<T> {
	const raw = opts?.allowEmpty
		? await jsonBody(req).catch(() => ({}))
		: await jsonBody(req);
	if (!raw || typeof raw !== "object" || Array.isArray(raw))
		throw badRequest("the body must be an object");
	const { assertion, ...rest } = raw as Record<string, unknown>;
	await requireFn(
		req,
		op,
		target,
		opts?.params ? opts.params(rest as T) : rest,
		assertion,
	);
	return rest as T;
}

export const act = <T extends object = Record<string, unknown>>(
	c: Context,
	op: string,
	target: { agent?: string; machine?: string } = {},
	opts?: { allowEmpty?: boolean; params?: (raw: T) => unknown },
) => actingBody<T>(c.req.raw, op, target, requireActing, opts);

export const web = {
	root: STATIC,
	htmlDelayMs: 0,
	build: null as string | null,
	previous: [] as string[],
};
export function servedBuild(): string | undefined {
	if (web.build) return web.build === "none" ? undefined : web.build;
	try {
		return /<meta name="pulsar-build" content="([0-9a-f]+)">/.exec(
			readFileSync(join(web.root, "index.html"), "utf8"),
		)?.[1];
	} catch {
		return undefined;
	}
}

export const bootState = { id: `b${Date.now().toString(36)}`, seq: 0 };
export const identityState = { left: 0, eventsOnly: false };
export const clientErrorState = {
	tracker: new ClientErrors(),
	log: [] as { report: ClientErrorReport; beacon: boolean }[],
};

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
export const holds = new Map<
	string,
	{ waiting: number; release: () => void; gate: Promise<void> }
>();
export function holdFor(name: string) {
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
export const faultsState: {
	rules: FaultRule[];
	echoMs: number;
	echoHold?: string;
} = { rules: [], echoMs: 0 };
export const sentByClientId = new Map<string, SendDone>();

export function faultFor(req: Request, path: string): FaultRule | null {
	let plain = path;
	try {
		plain = decodeURIComponent(path);
	} catch {}
	const r = faultsState.rules.find(
		(f) =>
			(f.count ?? 1) > 0 &&
			(!f.method || f.method === req.method) &&
			(path.startsWith(f.path) || plain.startsWith(f.path)),
	);
	if (!r) return null;
	if (r.count !== undefined) r.count--;
	return r;
}
export const faultError = (status: number) =>
	err(status, "mock_fault", `injected failure (${status})`);

export function intParam(
	q: URLSearchParams | Context,
	name: string,
	dflt: number,
	max: number,
): number {
	const raw = q instanceof URLSearchParams ? q.get(name) : q.req.query(name);
	if (raw === null || raw === undefined || raw === "") return dflt;
	const n = Number(raw);
	if (!Number.isInteger(n) || n < 1 || n > max)
		throw badRequest(`${name}: expected an integer from 1 to ${max}`);
	return n;
}
export function enumParam<T extends string>(
	q: URLSearchParams | Context,
	name: string,
	values: readonly T[],
): T | undefined {
	const v = q instanceof URLSearchParams ? q.get(name) : q.req.query(name);
	if (v === null || v === undefined || v === "") return undefined;
	if (!values.includes(v as T))
		throw badRequest(`${name}: expected one of ${values.join(", ")}`);
	return v as T;
}

export const rtSaved = new Map<string, MockAgent>();
export const rtAdded = new Set<MockAgent>();
export function rtTouch(a: MockAgent) {
	if (!rtSaved.has(a.id) && !rtAdded.has(a))
		rtSaved.set(a.id, {
			...a,
			approval: a.approval ? { ...a.approval } : undefined,
		});
	return a;
}
