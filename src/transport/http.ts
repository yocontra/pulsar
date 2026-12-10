import { access, readFile, realpath, stat } from "node:fs/promises";
import type { IncomingMessage, Server, ServerResponse } from "node:http";
import { createSecureServer, Http2ServerRequest } from "node:http2";
import { createServer as createHttpsServer } from "node:https";
import type { Socket } from "node:net";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { createAdaptorServer } from "@hono/node-server";
import { type Context, Hono } from "hono";
import { bodyLimit } from "hono/body-limit";
import { renderSVG } from "uqr";
import { z } from "zod";
import { clientErrorLine } from "../diagnostics/client-errors.ts";
import {
	CLIENT_ERROR_MAX_BYTES,
	parseClientError,
} from "../diagnostics/client-errors-schema.ts";
import { isOwner } from "../federation/members.ts";
import { tailnetRpId } from "../federation/tailnet.ts";
import { hostedRequest } from "../hosted/wire.ts";
import { compressJson } from "../http/compress.ts";
import { EventHub, type HubOptions } from "../http/events.ts";
import {
	type Identity,
	type IdentityProvider,
	IdentityUnavailable,
	isLoopbackAddr,
	isTailscaleAddr,
	normalizeAddr,
} from "../http/identity.ts";
import {
	type AgentRow,
	type Approval,
	type AttentionItem,
	type Feature,
	TURN_NOTIFY_MODES,
	type UserSessionInfo,
} from "../http/wire.ts";
import { operatorName } from "../human-tag.ts";
import { daemonLog } from "../log.ts";
import { installRoot, retainedBuilds } from "../paths.ts";
import { RpcError } from "../rpc.ts";
import { ATTACH_LIMITS } from "../service/attachments.ts";
import { ACTING_OPS } from "../service/authorize.ts";
import {
	type Principal,
	principalLabel,
	requesterOf,
} from "../service/caller.ts";
import { fileWriteParams } from "../service/files.ts";
import { listForgeIssues } from "../service/forges.ts";
import {
	commitParams,
	mergeParams,
	prParams,
	pushParams,
} from "../service/git.ts";
import type { PulsarService, RelyingParty } from "../service/index.ts";
import { inspectInput } from "../service/inspector.ts";
import { LIMITS } from "../service/limits.ts";
import {
	commentParams,
	replyParams,
	resolveParams,
	reviewParams,
} from "../service/pr-review.ts";
import {
	decodeCursor,
	encodeCursor,
	FACET_KEYS,
	Views,
} from "../service/views.ts";
import { sharedAddress } from "../shared-address.ts";
import { RECEIPT_STATES } from "../types.ts";
import { MAX_UPLOAD_IMAGES, UPLOAD_IMAGE_ID } from "../upload-images.ts";
import { serveStatic } from "./static.ts";

/**
 * The app's HTTP transport: REST under `/api/v1`, live updates by SSE, and
 * the static app from `dist/web/`. Every request is the pool owner or is
 * refused:
 *
 * 1. Host must be one of this node's app hosts (blocks DNS rebinding), an
 *    `Origin`, when sent, one of the allowed origins, and a browser's
 *    `Sec-Fetch-Site` never `cross-site`.
 * 2. Identity comes from the TCP connection only: the IdentityProvider
 *    (`tailscale whois` on the remote address and port) names the login and
 *    node. A login other than the pool owner's is refused. No header can
 *    claim an identity.
 * 3. API calls carry `X-Pulsar: 1` (a page on another site cannot add it
 *    without a CORS preflight, which only allowed origins pass). Exceptions:
 *    `GET /api/v1/hello` (identity only), and `GET /events` and `GET /qr` from
 *    a same-origin browser context (`Sec-Fetch-Site: same-origin`, which
 *    pages cannot forge), so a native EventSource or `<img>` works.
 *
 * Plus strict CORS (allowed origins echoed, no wildcard, no credentials),
 * `Cache-Control: no-store` on the API, and CSP/nosniff/referrer headers on
 * everything. The daemon binds loopback (dev) or its Tailscale addresses
 * (TLS); never 0.0.0.0.
 */
export interface HttpOptions {
	identity: IdentityProvider;
	/** The pool owner's login; every other login is refused. */
	owner: string;
	/** The owner's user id, when known: a caller must have it too. */
	ownerId?: string;
	/** Addresses to bind: loopback in dev, this node's Tailscale IPs with TLS. */
	hosts: string[];
	/** 0 picks a free port (tests). */
	port: number;
	/** Certificate and key files (`tailscale cert`'s or the operator's own); without them, loopback only. */
	tls?: { cert: string; key: string };
	/** This node's MagicDNS name: the app's origin with TLS. */
	publicName?: string;
	/** The WebAuthn RP id with TLS; the tailnet's MagicDNS suffix by default. */
	rpId?: string;
	/** More allowed origins (other pool nodes, later). */
	extraOrigins?: string[];
	/** Where the built app lives; null for none. Defaults to `dist/web/`. */
	webRoot?: string | null;
	hub?: HubOptions;
	/**
	 * Whether a device runs pulsar (tests). By default: this node or a linked
	 * pool machine, and every loopback caller in development (no TLS).
	 */
	pulsarNode?: (node: string) => boolean;
	/**
	 * Tests and benchmarks only: TLS on loopback (with a test certificate)
	 * and more accepted Host values (a latency proxy's port).
	 */
	testing?: {
		loopbackTls?: boolean;
		extraHosts?: string[];
		/** HTTP/1.1 only over TLS (the benchmark's baseline). */
		http1?: boolean;
	};
}

/**
 * The connection a request came on: for HTTP/2 the session's TLS socket
 * (every stream of a connection shares it), else the request's socket.
 */
export function connectionOf(incoming: unknown): Socket | undefined {
	if (incoming instanceof Http2ServerRequest)
		return (incoming.stream.session?.socket as Socket | undefined) ?? undefined;
	return (incoming as { socket?: Socket } | undefined)?.socket;
}

/** Serves `/fed/v1` (federation between pool nodes); it checks the caller itself. */
export interface FedHandler {
	handle(req: Request, who: Identity | null): Promise<Response>;
}

type UserPrincipal = Extract<Principal, { kind: "human" }> & { nodeId: string };

type Env = {
	Bindings: { incoming: IncomingMessage; outgoing: ServerResponse };
	Variables: {
		principal: UserPrincipal;
		teamApp: boolean;
		teamIdentity: boolean;
		/** The passkey session the request's bearer token names, if any. */
		session: UserSessionInfo | null;
		/** Set by a route whose successful response may be cached privately. */
		cacheControl?: string;
	};
};

// img-src: the app shows transcript images as blob: URLs it fetched with X-Pulsar.
// frame-src: a transcript PDF opens in an in-app frame from such a blob: URL
// (the app checks the bytes are application/pdf first); nothing else frames.
// frame-ancestors 'self': WebKit applies this CSP to that blob: document too,
// so 'none' would refuse it; other origins still can't frame the app.
const CSP =
	"default-src 'self'; script-src 'self'; img-src 'self' data: blob:; frame-src 'self' blob:; frame-ancestors 'self'; base-uri 'none'; form-action 'none'; object-src 'none'";

const STATUS: Record<string, number> = {
	bad_request: 400,
	bad_cursor: 400,
	forbidden: 403,
	not_owner: 403,
	not_found: 404,
	unknown_method: 404,
	no_recipients: 404,
	subagent_unreachable: 409,
	gone: 410,
	drift: 409,
	stale_token: 409,
	conflict: 409,
	confirm: 409,
	decided: 409,
	no_passkey: 409,
	not_a_terminal: 403,
	bad_assertion: 403,
	too_large: 413,
	unsupported_media: 415,
	rate_limited: 429,
	session_required: 401,
	not_implemented: 501,
	unreachable: 503,
	upgrade: 426,
	// Git actions (src/git-actions.ts): git said no, a guard refused, or the
	// operator must confirm first (the agent works; the default branch).
	git_failed: 409,
	git_refused: 409,
	confirm_busy: 409,
	confirm_default: 409,
};

/** Refuses any bind address that is not loopback or (with TLS) a Tailscale address. */
export function checkBindAddress(host: string, tls: boolean) {
	const a = normalizeAddr(host);
	if (!a || a === "0.0.0.0" || a === "::")
		throw new Error(`refusing to bind ${host || "every interface"}`);
	if (tls ? !isTailscaleAddr(a) : !isLoopbackAddr(a))
		throw new Error(
			tls
				? `refusing to bind ${host}: not a Tailscale address`
				: `refusing to bind ${host}: plain HTTP is loopback only`,
		);
}

async function defaultWebRoot(): Promise<string | null> {
	for (const rel of ["./web/", "../../dist/web/"]) {
		const dir = fileURLToPath(new URL(rel, import.meta.url));
		try {
			await access(join(dir, "index.html"));
			return dir;
		} catch {}
	}
	return null;
}

const optionalText = (max: number) => z.string().max(max).optional();
const limit = (dflt: number, max: number) =>
	z.coerce.number().int().min(1).max(max).default(dflt);
const TreeSort = z.enum(["needs", "busy", "recent", "name"]);
const AgentSort = z.enum(["attention", "recent", "name", "busy"]);

const Q = {
	tree: z.object({
		group: z.enum(["machines", "projects"]).default("machines"),
		filter: optionalText(2000),
		sort: TreeSort.optional(),
		cursor: optionalText(100),
		limit: limit(50, 500),
		expand: optionalText(2000),
	}),
	children: z.object({
		filter: optionalText(2000),
		sort: TreeSort.optional(),
		cursor: optionalText(100),
		limit: limit(100, 1000),
	}),
	agents: z.object({
		selector: optionalText(4000),
		sort: AgentSort.default("attention"),
		cursor: optionalText(100),
		limit: limit(50, 500),
		archived: z.enum(["exclude", "include", "only"]).optional(),
	}),
	facets: z.object({
		selector: optionalText(4000),
		facet: z.enum(FACET_KEYS).optional(),
		q: optionalText(200),
		top: limit(8, 100),
	}),
	saved: z.object({
		q: z.string().max(200).default(""),
		scope: z.enum(["all", "local", "peers"]).default("all"),
	}),
	search: z.object({ q: z.string().max(200).default("") }),
	searchMessages: z.object({
		q: z.string().max(200).default(""),
		agent: optionalText(500),
		cursor: optionalText(4096),
		limit: limit(20, 200),
		saved: z.literal("1").optional(),
	}),
	recent: z.object({ limit: limit(10, 50) }),
	transcript: z.object({
		cursor: optionalText(2000),
		stream: optionalText(100),
	}),
	changes: z.object({
		cursor: optionalText(128),
		mode: z.enum(["worktree", "base"]).default("worktree"),
	}),
	changeFile: z.object({
		cursor: optionalText(128),
		mode: z.enum(["worktree", "base"]).default("worktree"),
		path: z.string().min(1).max(4096),
	}),
	files: z.object({ q: z.string().max(200).default("") }),
	fileTree: z.object({ path: z.string().max(4096).default("") }),
	fileContent: z.object({
		path: z.string().min(1).max(4096),
		raw: z.enum(["1"]).optional(),
		reveal: z.enum(["1"]).optional(),
	}),
	receipts: z.object({
		state: z.enum(RECEIPT_STATES).optional(),
		cursor: optionalText(100),
		limit: limit(100, 500),
	}),
	usage: z.object({
		period: z.enum(["24h", "7d", "30d", "90d"]).default("7d"),
		/** Minutes east of UTC, for local days. */
		tz: z.coerce.number().int().min(-1440).max(1440).default(0),
		/** Read new session lines first (waits a few seconds at most). */
		refresh: z.enum(["0", "1"]).optional(),
	}),
	/** `refresh=1`: run doctor now on every machine, not a recent report. */
	diagnostics: z.object({ refresh: z.enum(["0", "1"]).optional() }),
};

const PriceNumber = z.number().min(0).max(10_000);
const UsagePriceBody = z
	.object({
		model: z.string().min(1).max(200),
		/** Dollars per million tokens; null drops the edit (back to the default). */
		price: z
			.object({
				input: PriceNumber,
				output: PriceNumber,
				cacheRead: PriceNumber,
				cacheWrite5m: PriceNumber,
				cacheWrite1h: PriceNumber,
			})
			.strict()
			.nullable(),
	})
	.strict();

const LimitSettingsBody = z
	.object({
		enabled: z.boolean().optional(),
		/** 1 to 3 whole percents from 1 to 99. */
		thresholds: z
			.array(z.number().int().min(1).max(99))
			.min(1)
			.max(3)
			.optional(),
	})
	.strict();

/** How long `GET /usage?refresh=1` waits for the scan before answering anyway. */
const USAGE_REFRESH_WAIT_MS = 8000;

const SendBody = z
	.object({
		forwardRefs: z
			.array(z.string().regex(UPLOAD_IMAGE_ID))
			.min(1)
			.max(MAX_UPLOAD_IMAGES)
			.optional(),
		imageRefs: z
			.array(z.string().regex(UPLOAD_IMAGE_ID))
			.min(1)
			.max(MAX_UPLOAD_IMAGES)
			.optional(),
		to: z.string().max(4000).optional(),
		ids: z.array(z.string().min(1).max(300)).max(LIMITS.maxSendIds).optional(),
		body: z
			.string()
			.max(LIMITS.maxBody * 2)
			.optional(),
		priority: z.enum(["urgent", "normal", "fyi"]).default("normal"),
		expectReply: z.boolean().default(false),
		dryRun: z.boolean().default(false),
		resolveToken: z.string().max(100).optional(),
		viaParent: z.boolean().optional(),
		clientId: z
			.string()
			.regex(/^[A-Za-z0-9_.:-]{8,100}$/)
			.optional(),
	})
	.strict();

const SessionOptionsBody = z
	.object({ device: z.string().max(200).optional() })
	.strict();

const SessionVerifyBody = z
	.object({ requestId: z.string().max(200), assertion: z.unknown() })
	.strict();

const SubscriptionBody = z
	.object({
		expanded: z.array(z.string().max(1000)).max(500).default([]),
		window: z
			.object({
				group: z.enum(["machines", "projects"]),
				filter: z.string().max(2000).optional(),
			})
			.nullable()
			.default(null),
		session: z.string().max(300).nullable().default(null),
		/** Agents whose subagent list the app shows (an expanded row, a page). */
		subagents: z.array(z.string().max(300)).max(50).default([]),
		query: z.string().max(4000).nullable().default(null),
		results: z
			.object({
				selector: z.string().max(4000),
				sort: AgentSort.optional(),
				offset: z.number().int().min(0).max(100_000).optional(),
				limit: z.number().int().min(1).max(500).optional(),
			})
			.nullable()
			.default(null),
		receipts: z.array(z.string().max(100)).max(50).default([]),
		/** Agents whose queue strip the app shows. */
		queue: z.array(z.string().max(300)).max(10).default([]),
		/** Agents whose git status the app shows. */
		git: z.array(z.string().max(300)).max(20).default([]),
		changes: z
			.object({
				agent: z.string().max(300),
				mode: z.enum(["worktree", "base"]),
			})
			.nullable()
			.default(null),
	})
	.strict();

/** `POST /agents/:id/attachments`: the manifest (checked by the handler) and, on another machine, the assertion. */
const AttachmentsBody = z
	.object({ manifest: z.unknown(), assertion: z.unknown().optional() })
	.strict();
/** `POST /api/v1/client-errors`: may come as a beacon, without X-Pulsar. */
const CLIENT_ERRORS = "/api/v1/client-errors";
/** `PUT /api/v1/agents/:id/attachments/:upload/:index`: exempt from the 2 MB JSON limit. */
const ATTACHMENT_PUT = /^\/api\/v1\/agents\/.+\/attachments\/[^/]+\/\d+$/;
const Decision = z.enum(["allow-once", "allow-session", "deny", "answer"]);
const AssertionOnlyBody = z
	.object({ assertion: z.unknown().optional() })
	.strict();
/** `POST /acting/options`: the home node's challenge for one acting op (src/service/acting.ts). */
const ActingOptionsBody = z
	.object({
		op: z.enum(ACTING_OPS),
		agent: z.string().max(600).optional(),
		machine: z.string().max(200).optional(),
		params: z.unknown().optional(),
	})
	.strict();
/** `POST /agents/launch`: params go to the handler as sent (the challenge signs them). */
const LaunchBody = z
	.object({
		machine: z.string().max(200).optional(),
		params: z.unknown(),
		assertion: z.unknown().optional(),
	})
	.strict();
const LaunchRefsQuery = z.object({ cwd: z.string().min(1).max(4096) });
const ProfileBody = z
	.object({
		id: z.string().max(128).optional(),
		name: z.string().trim().min(1).max(128),
		harness: z.string().max(64).nullable().optional(),
		model: z.string().max(200).nullable().optional(),
		effort: z.string().max(64).nullable().optional(),
		mode: z.string().max(64).nullable().optional(),
		worktree: z.boolean().optional(),
		copyEnv: z.boolean().optional(),
		tags: z.array(z.string().max(64)).max(32).optional(),
		promptPrefix: z.string().max(4000).nullable().optional(),
		setupCmd: z.string().max(1000).nullable().optional(),
	})
	.strict();
const ControlPolicyBody = z
	.object({
		policy: z.enum(["confirm", "auto-owned", "deny"]),
	})
	.strict();
const ScriptRunBody = z
	.object({
		scriptId: z.string().min(1).max(200),
		assertion: z.unknown().optional(),
	})
	.strict();
const ForkBody = z
	.object({
		worktree: z.boolean().optional(),
		copyEnv: z.boolean().optional(),
		branch: z.string().max(250).optional(),
		base: z.string().max(250).optional(),
		harness: z.string().max(64).optional(),
		model: z.string().max(200).optional(),
		effort: z.string().max(64).optional(),
		profile: z.string().max(128).optional(),
		prompt: z.string().max(16000).optional(),
		name: z.string().max(80).optional(),
		ref: z.string().max(200).optional(),
		assertion: z.unknown().optional(),
	})
	.strict();
const CheckpointCreateBody = z
	.object({
		label: z.string().max(240).optional(),
		turnId: z.string().max(200).optional(),
		eventId: z.string().max(200).optional(),
		assertion: z.unknown().optional(),
	})
	.strict();
const TerminalOpenBody = z
	.object({
		mode: z.enum(["attach", "shell"]).optional(),
		cols: z.number().int().min(20).max(400).optional(),
		rows: z.number().int().min(5).max(150).optional(),
		assertion: z.unknown().optional(),
	})
	.strict();
const TerminalInputBody = z
	.object({
		data: z.string().min(1).max(16384),
	})
	.strict();
const TerminalResizeBody = z
	.object({
		cols: z.number().int().min(20).max(400),
		rows: z.number().int().min(5).max(150),
	})
	.strict();
const RoomCreateBody = z
	.object({
		slug: z.string().trim().min(1).max(64),
		title: z.string().trim().max(200).optional(),
		goal: z.string().max(4000).nullable().optional(),
		kind: z.enum(["room", "swarm", "committee"]).optional(),
		members: z.array(z.string().max(200)).max(64).optional(),
	})
	.strict();
const RoomMessageBody = z
	.object({
		body: z.string().min(1).max(32000),
		title: z.string().trim().max(200).optional(),
		goal: z.string().max(4000).nullable().optional(),
		kind: z.enum(["room", "swarm", "committee"]).optional(),
		members: z.array(z.string().max(200)).max(64).optional(),
		priority: z.enum(["urgent", "normal", "fyi"]).optional(),
		pinned: z.boolean().optional(),
		replyTo: z.string().max(120).nullable().optional(),
	})
	.strict();
const RoomMemberBody = z
	.object({
		member: z.string().trim().min(1).max(200),
		role: z
			.enum([
				"coordinator",
				"worker",
				"verifier",
				"monitor",
				"member",
				"operator",
			])
			.optional(),
	})
	.strict();
const RoomPinBody = z.object({ pinned: z.boolean().default(true) }).strict();
const RoomArchiveBody = z
	.object({ archived: z.boolean().default(true) })
	.strict();
const CommitteeBody = z
	.object({
		topic: z.string().trim().min(1).max(4000),
		slug: z.string().trim().max(64).optional(),
		title: z.string().trim().max(200).optional(),
		agentIds: z.array(z.string().max(200)).max(16).optional(),
	})
	.strict();
const AdvisorBody = z
	.object({
		question: z.string().trim().min(1).max(4000),
		targetAgentId: z.string().max(200).optional(),
		advisorId: z.string().max(200).optional(),
		slug: z.string().trim().max(64).optional(),
		title: z.string().trim().max(200).optional(),
	})
	.strict();
const LaneTaskInputSchema = z.object({
	id: z.string().max(64).optional(),
	title: z.string().trim().min(1).max(240),
	description: z.string().max(8000).nullable().optional(),
	priority: z.number().int().min(-100).max(100).optional(),
	deps: z.array(z.string().max(64)).max(32).optional(),
	files: z.array(z.string().max(500)).max(64).optional(),
	maxAttempts: z.number().int().min(1).max(20).optional(),
});
const LaneCreateBody = z
	.object({
		action: z.literal("create").optional(),
		slug: z.string().trim().min(1).max(64),
		title: z.string().trim().min(1).max(200),
		goal: z.string().max(2000).nullable().optional(),
		roomSlug: z.string().trim().max(64).nullable().optional(),
		tasks: z.array(LaneTaskInputSchema).max(200).optional(),
		assertion: z.unknown().optional(),
	})
	.strict();
const LaneTasksBody = z
	.object({
		action: z.literal("add_tasks").optional(),
		slug: z.string().trim().min(1).max(64).optional(),
		tasks: z.array(LaneTaskInputSchema).min(1).max(200),
		assertion: z.unknown().optional(),
	})
	.strict();
const ScheduleCreateBody = z
	.object({
		action: z.literal("create").optional(),
		name: z.string().trim().min(1).max(120),
		kind: z.enum(["cron", "heartbeat"]),
		expr: z.string().max(120).nullable().optional(),
		intervalSec: z.number().int().min(10).max(86_400).optional(),
		target: z.string().trim().min(1).max(200),
		prompt: z.string().max(8000).default(""),
		skipIfBusy: z.boolean().optional(),
		assertion: z.unknown().optional(),
	})
	.strict();
const ScheduleUpdateBody = z
	.object({
		name: z.string().trim().min(1).max(120).optional(),
		expr: z.string().max(120).nullable().optional(),
		intervalSec: z.number().int().min(10).max(86_400).optional(),
		target: z.string().trim().min(1).max(200).optional(),
		prompt: z.string().max(8000).optional(),
		skipIfBusy: z.boolean().optional(),
		assertion: z.unknown().optional(),
	})
	.strict();
const WhyQuery = z.object({
	sha: z.string().min(4).max(64),
	repoRoot: optionalText(4096),
});
// The answer is checked against its prompt by the approvals service.
const Answer = z.record(z.string(), z.unknown()).optional();
const ApprovalOptionsBody = z
	.object({
		decision: Decision,
		note: z.string().max(2000).optional(),
		answer: Answer,
	})
	.strict();
// A passkey assertion, or (a prompt on this machine) the request's passkey
// session plus the input hash and rules the card showed.
const DecideBody = ApprovalOptionsBody.extend({
	assertion: z.record(z.string(), z.unknown()).optional(),
	inputHash: z.string().max(128).optional(),
	sessionRules: z.array(z.string().max(4000)).max(200).nullable().optional(),
});
const RegisterOptionsBody = z
	.object({ label: z.string().max(80).default("browser") })
	.strict();
const RegisterVerifyBody = z
	.object({ response: z.record(z.string(), z.unknown()) })
	.strict();

const PushSubscribeBody = z
	.object({
		endpoint: z.string().url().max(2000),
		keys: z
			.object({
				p256dh: z.string().regex(/^[\w-]{80,100}$/),
				auth: z.string().regex(/^[\w-]{16,40}$/),
			})
			.strip(),
		expirationTime: z.number().nullable().optional(),
	})
	.strip();
const PushUnsubscribeBody = z
	.object({ endpoint: z.string().max(2000) })
	.strict();
const PushSettingsBody = z
	.object({
		endpoint: z.string().max(2000),
		turns: z.enum(TURN_NOTIFY_MODES).optional(),
		inApp: z.boolean().optional(),
		previews: z.boolean().optional(),
		commandApprovals: z.boolean().optional(),
	})
	.strict();

function parse<T extends z.ZodType>(schema: T, value: unknown): z.infer<T> {
	const r = schema.safeParse(value);
	if (!r.success)
		throw new RpcError(
			"bad_request",
			r.error.issues
				.map((i) => `${i.path.join(".") || "request"}: ${i.message}`)
				.join("; "),
		);
	return r.data;
}

/** Routes that change what the user is told or who is signed in need a passkey session. */
function requireSession(c: Context<Env>) {
	if (!c.get("session"))
		throw new RpcError(
			"session_required",
			"prove you're human first (Prove Human, Face ID / Touch ID)",
		);
}

async function jsonBody(c: Context<Env>): Promise<unknown> {
	try {
		return await c.req.json();
	} catch {
		throw new RpcError("bad_request", "the body must be JSON");
	}
}

async function optionalJsonBody(c: Context<Env>): Promise<unknown> {
	const text = await c.req.text();
	if (!text.trim()) return {};
	try {
		return JSON.parse(text);
	} catch {
		throw new RpcError("bad_request", "the body must be JSON");
	}
}

function decodeParam(raw: string): string {
	try {
		return raw.includes("%") ? decodeURIComponent(raw) : raw;
	} catch {
		throw new RpcError("bad_request", "invalid URI encoding");
	}
}

export class HttpTransport {
	readonly app = new Hono<Env>();
	readonly hub: EventHub;
	private readonly service: PulsarService;
	private readonly opts: HttpOptions;
	private servers: Server[] = [];
	/** Federation (`/fed/v1`), once this node joins a pool. */
	fed: FedHandler | null = null;
	/** Where non-fatal problems go (the daemon log). */
	onWarn: (line: string) => void = () => {};
	private boundPort = 0;
	private allowedHosts = new Set<string>();
	private allowedOrigins = new Set<string>();
	private readonly webRoot: Promise<string | null>;
	/** One identity lookup per connection. */
	private identities = new WeakMap<Socket, Promise<Identity | null>>();
	/** Open TLS connections (HTTP/2 sessions and HTTP/1.1), destroyed on close. */
	private conns = new Set<Socket>();

	constructor(service: PulsarService, opts: HttpOptions) {
		if (opts.hosts.length === 0) throw new Error("no address to bind");
		for (const h of opts.hosts)
			checkBindAddress(h, Boolean(opts.tls) && !opts.testing?.loopbackTls);
		if (opts.tls && !opts.publicName)
			throw new Error("TLS needs the node's MagicDNS name");
		this.service = service;
		this.opts = opts;
		this.webRoot =
			opts.webRoot === undefined
				? defaultWebRoot()
				: Promise.resolve(opts.webRoot);
		this.hub = new EventHub(service, opts.hub);
		this.routes();
	}

	get port() {
		return this.boundPort;
	}

	/**
	 * Whether a browser on `node` runs on a pulsar node (this one or a pool
	 * peer): its passkey sessions last 12 h, a phone's or tablet's 7 days.
	 */
	private isPulsarNode(node: string): boolean {
		if (this.opts.pulsarNode) return this.opts.pulsarNode(node);
		if (!this.opts.tls) return true;
		const n = node.toLowerCase().split(".")[0]!;
		if (n === this.service.machine.toLowerCase()) return true;
		return (
			this.service.registry.pool
				?.machines()
				.some((m) => m.name.toLowerCase() === n) ?? false
		);
	}

	/** The app's URL (what `pulsar qr` and `GET /qr` encode). */
	get url(): string {
		return this.opts.tls
			? `https://${this.opts.publicName}${this.boundPort === 443 ? "" : `:${this.boundPort}`}/`
			: `http://127.0.0.1:${this.boundPort}/`;
	}

	get origins(): string[] {
		return [...this.allowedOrigins];
	}

	async listen() {
		const fetch = this.app.fetch;
		let port = this.opts.port;
		for (const [i, host] of this.opts.hosts.entries()) {
			// TLS: HTTP/2, so the app's ~40 first-load files and its event stream
			// share one connection instead of queueing on six; HTTP/1.1 too
			// (federation peers, older clients) by ALPN.
			const server = (
				this.opts.tls && this.opts.testing?.http1
					? createAdaptorServer({
							fetch,
							createServer: createHttpsServer,
							serverOptions: await this.tlsFiles(),
						})
					: this.opts.tls
						? createAdaptorServer({
								fetch,
								createServer: createSecureServer,
								serverOptions: { ...(await this.tlsFiles()), allowHTTP1: true },
							})
						: createAdaptorServer({ fetch })
			) as Server;
			if (this.opts.tls)
				server.on("secureConnection", (s: Socket) => {
					this.conns.add(s);
					s.once("close", () => this.conns.delete(s));
				});
			try {
				await new Promise<void>((resolveListen, reject) => {
					server.once("error", reject);
					server.listen(port, host, () => {
						server.off("error", reject);
						resolveListen();
					});
				});
			} catch (e) {
				// The first address must bind; a later one (often IPv6) may be skipped.
				if (i === 0) {
					await this.close();
					throw e;
				}
				this.onWarn(`could not bind ${host}: ${(e as Error).message}`);
				continue;
			}
			server.on("error", (e) => {
				this.onWarn(`http server error: ${(e as Error).message}`);
			});
			// Every address shares the first one's port.
			port = (server.address() as { port: number }).port;
			this.servers.push(server);
		}
		this.boundPort = port;
		this.computeOrigins();
		this.hub.start();
		return { port, url: this.url };
	}

	private async tlsFiles() {
		const tls = this.opts.tls!;
		const [cert, key] = await Promise.all([
			readFile(tls.cert),
			readFile(tls.key),
		]);
		return { cert, key };
	}

	/** Swaps in a renewed certificate without dropping connections. */
	async reloadTls() {
		if (!this.opts.tls) return;
		const ctx = await this.tlsFiles();
		for (const s of this.servers)
			(s as unknown as { setSecureContext(o: object): void }).setSecureContext(
				ctx,
			);
	}

	async close() {
		this.hub.stop();
		await Promise.all(
			this.servers.map(
				(s) =>
					new Promise<void>((done) => {
						s.close(() => done());
						(s as { closeAllConnections?: () => void }).closeAllConnections?.();
						// HTTP/2 sessions (an open event stream never ends on its own).
						for (const c of this.conns) c.destroy();
					}),
			),
		);
		this.servers = [];
	}

	private computeOrigins() {
		const port = this.boundPort;
		const hosts: string[] = [];
		if (this.opts.tls) {
			const name = this.opts.publicName!.toLowerCase();
			hosts.push(`${name}:${port}`);
			if (port === 443) hosts.push(name);
		} else {
			hosts.push(`127.0.0.1:${port}`, `localhost:${port}`);
		}
		hosts.push(...(this.opts.testing?.extraHosts ?? []));
		const scheme = this.opts.tls ? "https" : "http";
		this.allowedOrigins = new Set(
			hosts.map((h) => `${scheme}://${h}`).concat(this.opts.extraOrigins ?? []),
		);
		this.allowedHosts = new Set(hosts);
	}

	/**
	 * The WebAuthn relying party for this node: the tailnet's MagicDNS suffix
	 * with TLS (`tail1234.ts.net`, or a Headscale base domain; shared by the
	 * pool's nodes so a home node can verify a ceremony relayed through
	 * another node's app; see `tailnetRpId`),
	 * `localhost` in loopback development (WebAuthn refuses IP addresses).
	 * Credentials still belong to the node that enrolled them; origins stay
	 * this node's own.
	 */
	relyingParty(): RelyingParty {
		return {
			rpId: this.opts.tls
				? (this.opts.rpId ?? tailnetRpId(this.opts.publicName!))
				: "localhost",
			origins: this.origins,
			node: this.service.machine,
		};
	}

	private identify(c: Context<Env>): Promise<Identity | null> {
		const socket = connectionOf(c.env?.incoming);
		if (!socket?.remoteAddress || !socket.remotePort)
			return Promise.resolve(null);
		let found = this.identities.get(socket);
		if (!found) {
			// After TLS, per request, never inside the handshake: a slow lookup
			// holds this request only. Only a confirmed identity is kept for the
			// connection; a failed, unavailable or stale one (served while whois
			// checks the address again) is asked again next time.
			const addr = socket.remoteAddress;
			const provider = this.opts.identity;
			const lookup = provider
				.identify(addr, socket.remotePort)
				.catch((e) => {
					if (e instanceof IdentityUnavailable) throw e;
					return null;
				})
				.then(
					(id) => {
						const keep = !!id && (provider.confirmed?.(addr) ?? true);
						const team =
							id?.sharedOperator &&
							!isOwner(id, this.opts.owner, this.opts.ownerId ?? null);
						if ((!keep || team) && this.identities.get(socket) === lookup)
							this.identities.delete(socket);
						return team && !keep ? null : id;
					},
					(e) => {
						if (this.identities.get(socket) === lookup)
							this.identities.delete(socket);
						throw e;
					},
				);
			found = lookup;
			this.identities.set(socket, found);
		}
		return found;
	}

	private routes() {
		const app = this.app;
		const refuse = (
			c: Context<Env>,
			status: 403 | 421,
			code: string,
			message: string,
		) => c.json({ error: { code, message } }, status);
		/** Who is calling, or a 503 to retry when that could not be found out in time. */
		const identity = async (
			c: Context<Env>,
		): Promise<{ who: Identity | null } | { retry: Response }> => {
			try {
				return { who: await this.identify(c) };
			} catch (e) {
				if (!(e instanceof IdentityUnavailable)) throw e;
				return {
					retry: c.json(
						{ error: { code: "identity_unavailable", message: e.message } },
						503,
						{ "Retry-After": "2" },
					),
				};
			}
		};

		// Security headers on everything, refusals and errors included.
		app.use("*", async (c, next) => {
			await next();
			const h = c.res.headers;
			const csp = h.get("Content-Security-Policy");
			// A route's own sandbox CSP (transcript media / visual preview) is stricter: keep it.
			if (!csp?.startsWith("sandbox")) h.set("Content-Security-Policy", CSP);
			h.set("X-Content-Type-Options", "nosniff");
			h.set("Referrer-Policy", "no-referrer");
			h.set(
				"X-Frame-Options",
				csp?.startsWith("sandbox allow-scripts") ? "SAMEORIGIN" : "DENY",
			);
			h.set("Cross-Origin-Opener-Policy", "same-origin");
			const cacheable = c.get("cacheControl");
			if (cacheable && c.res.status === 200) h.set("Cache-Control", cacheable);
			else if (c.req.path.startsWith("/api/"))
				h.set("Cache-Control", "no-store");
			else if (!h.has("Cache-Control")) h.set("Cache-Control", "no-cache");
		});

		// Host, Origin and fetch-site: the browser-side checks.
		app.use("*", async (c, next) => {
			// HTTP/2 names the host in :authority (no Host header).
			const incoming = c.env?.incoming;
			const host = (
				c.req.header("host") ??
				(incoming instanceof Http2ServerRequest ? incoming.authority : "") ??
				""
			).toLowerCase();
			if (!this.allowedHosts.has(host))
				return refuse(c, 421, "bad_host", `unknown host ${host || "(none)"}`);
			const origin = c.req.header("origin");
			if (origin !== undefined && !this.allowedOrigins.has(origin))
				return refuse(c, 403, "bad_origin", "origin not allowed");
			if (c.req.header("sec-fetch-site") === "cross-site")
				return refuse(c, 403, "bad_origin", "cross-site request");
			await next();
		});

		// Federation: pool nodes (the owner's, or allowed tagged nodes) as peers.
		// The handler checks the connection's identity itself; a tagged node
		// never gets past the owner check below.
		app.all("/fed/*", async (c) => {
			if (!this.fed)
				return c.json(
					{
						error: { code: "not_found", message: "this node is not in a pool" },
					},
					404,
				);
			const id = await identity(c);
			if ("retry" in id) return id.retry;
			return this.fed.handle(c.req.raw, id.who);
		});

		// Identity: the connection's Tailscale identity must be the pool owner.
		app.use("*", async (c, next) => {
			const id = await identity(c);
			if ("retry" in id) return id.retry;
			const who = id.who;
			if (!who)
				return refuse(
					c,
					403,
					"not_owner",
					"could not identify this connection",
				);
			const owner = isOwner(who, this.opts.owner, this.opts.ownerId ?? null);
			const sharedPath =
				c.req.path === "/api/v1/shared" ||
				c.req.path.startsWith("/api/v1/shared/");
			const shellPath =
				c.req.method === "GET" &&
				([
					"/",
					"/shared",
					"/boot.js",
					"/prefs.js",
					"/preload.js",
					"/icon.svg",
					"/icon-192.png",
					"/apple-touch-icon.png",
					"/harness-marks.svg",
					"/manifest.webmanifest",
				].includes(c.req.path) ||
					c.req.path.startsWith("/_app/"));
			const proofPath =
				c.req.method === "POST" &&
				[
					"/api/v1/session/options",
					"/api/v1/session/verify",
					"/api/v1/passkeys/register/options",
					"/api/v1/passkeys/register/verify",
				].includes(c.req.path);
			if (
				!owner &&
				!(
					who.sharedOperator &&
					(c.req.path.startsWith("/api/v1/") || shellPath) &&
					sharing.any(sharingOwner)
				)
			)
				return refuse(
					c,
					403,
					"not_owner",
					`${who.login} is not this pool's owner`,
				);
			// A node the user denied (`pulsar mesh deny`) loses the app too.
			if (this.service.poolMembers.entry(who.nodeId)?.verdict === "deny")
				return refuse(
					c,
					403,
					"not_owner",
					`${who.node} is denied from this pool`,
				);
			c.set("teamIdentity", !owner);
			c.set(
				"teamApp",
				!owner && !sharedPath && !proofPath && c.req.path !== "/api/v1/hello",
			);
			// A passkey session (Authorization: Bearer) marks the user as present.
			const bearer = /^Bearer\s+(\S+)$/i.exec(
				c.req.header("authorization") ?? "",
			)?.[1];
			const login = owner ? who.login : who.sharedOperator!;
			const session = bearer
				? this.service.userSessions.check(bearer, login, who.nodeId)
				: null;
			c.set("session", session);
			c.set("principal", {
				kind: "human",
				login,
				node: who.node,
				nodeId: who.nodeId,
				name: operatorName(who.displayName, who.login),
				...(who.os ? { os: who.os } : {}),
				...(session ? { verified: true } : {}),
			});
			await next();
		});

		// API: CORS for allowed origins, then the custom-header check.
		app.use("/api/*", async (c, next) => {
			const origin = c.req.header("origin");
			if (c.req.method === "OPTIONS") {
				if (!origin) return c.body(null, 204);
				return c.body(null, 204, {
					"Access-Control-Allow-Origin": origin,
					"Access-Control-Allow-Methods": "GET, POST, PUT, PATCH, DELETE",
					"Access-Control-Allow-Headers":
						"X-Pulsar, Content-Type, Last-Event-ID, Authorization",
					"Access-Control-Max-Age": "600",
					Vary: "Origin",
				});
			}
			const path = c.req.path;
			const sameOrigin = c.req.header("sec-fetch-site") === "same-origin";
			const exempt =
				(c.req.method === "GET" &&
					(path === "/api/v1/hello" ||
						(sameOrigin &&
							(path === "/api/v1/events" ||
								path === "/api/v1/qr" ||
								/^\/api\/v1\/hitl\/[^/]+\/visual$/.test(path))))) ||
				// An app load error sent by `navigator.sendBeacon`, which can't
				// add headers; same-origin only (pages can't forge that header).
				(c.req.method === "POST" && sameOrigin && path === CLIENT_ERRORS);
			if (c.req.header("x-pulsar") !== "1" && !exempt)
				return refuse(
					c,
					403,
					"missing_header",
					"API calls need the X-Pulsar: 1 header",
				);
			await next();
			if (origin) {
				c.res.headers.set("Access-Control-Allow-Origin", origin);
				c.res.headers.append("Vary", "Origin");
			}
		});

		const jsonLimit = bodyLimit({
			maxSize: 2 * 1024 * 1024,
			onError: (c) =>
				c.json(
					{ error: { code: "too_large", message: "the body is over 2 MB" } },
					413,
				),
		});
		// An attachment's bytes stream with their own limit (src/service/attachments.ts).
		app.use("/api/*", (c, next) =>
			c.req.method === "PUT" && ATTACHMENT_PUT.test(c.req.path)
				? next()
				: jsonLimit(c, next),
		);

		app.onError((err, c) => {
			// Internal errors keep their details in the daemon log, not the response.
			if (!(err instanceof RpcError))
				this.onWarn(`http ${c.req.method} ${c.req.path}: ${err.message}`);
			const e =
				err instanceof RpcError
					? err
					: new RpcError("internal", "internal error");
			const status = (STATUS[e.code] ?? 500) as 400;
			return c.json(
				{
					error: { code: e.code, message: e.message },
					...(e.data && typeof e.data === "object" ? e.data : {}),
				},
				status,
			);
		});

		const api = new Hono<Env>();
		api.use("*", compressJson);
		const svc = this.service.app;
		const who = (c: Context<Env>) => c.get("principal");
		const sessionDevice = (me: UserPrincipal) => ({
			node: me.node,
			nodeId: me.nodeId,
			pulsarNode: this.isPulsarNode(me.node),
		});
		/** `label` leads the audit detail: the device, and how the session began. */
		const auditSessionStart = (
			me: UserPrincipal,
			session: UserSessionInfo,
			label: string,
		) =>
			this.service.store.audit({
				principal: principalLabel(me),
				op: "session.start",
				target: session.id,
				detail: `${label} · until ${new Date(session.expiresAt).toISOString()}`,
				ok: true,
			});

		const team = new Hono<{ Bindings: { outer: Context<Env> } }>().basePath(
			"/api/v1",
		);
		team.onError((e) => {
			throw e;
		});
		team.notFound((c) =>
			c.json(
				{
					error: {
						code: "forbidden",
						message: "This operation requires the home operator.",
					},
				},
				403,
			),
		);
		api.use("*", async (c, next) =>
			c.get("teamApp") ? team.fetch(c.req.raw, { outer: c }) : next(),
		);
		const buildHello = async (c: Context<Env>) => {
			const hello = svc.hello(who(c));
			return {
				...(c.get("teamIdentity")
					? {
							version: hello.version,
							machine: hello.machine,
							machineId: hello.machineId,
							fedProtocol: hello.fedProtocol,
							you: hello.you,
							features: [
								"tree",
								"facets",
								"send",
								"transcripts",
								"approvals",
								"stop",
							] satisfies Feature[],
							workers: [this.service.machine],
							machines: 1,
							agents: teamLive().length,
							firstRun: false,
							sharedAccess: true,
						}
					: hello),
				webBuild: await this.webBuild(),
				appUrl: this.url,
				session: c.get("session"),
				// The same rule as the session lifetime: a token may outlive a
				// reload only on a device that runs no pulsar (no agents there).
				persistSession: !this.isPulsarNode(who(c).node),
				canSession: this.service.passkeys.has(
					who(c).login,
					this.relyingParty(),
				),
			};
		};
		api.get("/hello", async (c) => c.json(await buildHello(c)));
		api.get("/bootstrap", async (c) => {
			const q = parse(Q.tree, c.req.query());
			const me = who(c);
			const [hello] = await Promise.all([buildHello(c)]);
			return c.json({
				hello,
				tree: svc.tree(me, q),
				attention: svc.attention(me),
				recent: svc.recent(me, 10),
			});
		});
		// Passkey sessions: Face ID / Touch ID once, then a bearer token for
		// user-framed sends, Stop and removing passkeys.
		api.post("/session/options", async (c) => {
			const body = parse(SessionOptionsBody, await jsonBody(c));
			return c.json(
				await this.service.userSessions.options(
					who(c).login,
					this.relyingParty(),
					body.device,
					who(c).nodeId,
				),
			);
		});
		api.post("/session/verify", async (c) => {
			const body = parse(SessionVerifyBody, await jsonBody(c));
			const me = who(c);
			const r = await this.service.userSessions.verify(
				me.login,
				this.relyingParty(),
				body,
				sessionDevice(me),
			);
			auditSessionStart(me, r.session, r.session.device);
			return c.json(r);
		});
		api.get("/sessions", (c) =>
			c.json({ sessions: this.service.userSessions.list(who(c).login) }),
		);
		api.post("/sessions/:id/revoke", (c) => {
			const me = who(c);
			// Signing out any browser, this one included, takes a passkey session.
			requireSession(c);
			const ok = this.service.userSessions.revoke(me.login, c.req.param("id"));
			this.service.store.audit({
				principal: principalLabel(me),
				op: "session.revoke",
				target: c.req.param("id"),
				detail: null,
				ok,
			});
			if (!ok) throw new RpcError("not_found", "no such session");
			return c.json({ ok: true });
		});
		api.get("/tree", (c) => {
			const q = parse(Q.tree, c.req.query());
			return c.json(svc.tree(who(c), q));
		});
		api.get("/tree/:nodeId/children", (c) => {
			const q = parse(Q.children, c.req.query());
			return c.json(svc.children(who(c), c.req.param("nodeId"), q));
		});
		api.get("/project-overlaps", async (c) => {
			const me = who(c);
			this.service.authorize(me, "transcript.read");
			const q = parse(
				z
					.object({
						project: z.string().min(1).max(512),
						machine: z.string().max(256).optional(),
					})
					.strict(),
				c.req.query(),
			);
			return c.json(await this.service.ask.overlaps(q.project, q.machine, me));
		});
		api.get("/catch-up", async (c) => {
			const me = who(c);
			const service = this.service;
			const requests = svc.attention(me).items;
			void service.catchUp
				.seed(
					[
						...service.registry.live(),
						...service.registry.observedSubagents(),
						...(service.registry.pool?.observedSubagents?.() ?? []),
						...service.registry
							.discoveredSubagents()
							.filter((a) => a.status !== "gone"),
						...service.registry
							.remoteAgents(true)
							.filter((a) => a.status !== "gone"),
					],
					service.transcripts,
					me,
				)
				.catch(() => {});
			return c.json({
				items: service.catchUp.list(me.login),
				requests,
				loading: service.catchUp.loading,
				coverage: service.catchUp.coverage,
			});
		});
		api.get("/catch-up/turn", async (c) => {
			const me = who(c);
			const { id, at } = parse(
				z.object({
					id: z.string().min(1).max(1024),
					at: z
						.string()
						.regex(/^\d+$/)
						.transform(Number)
						.pipe(z.number().int()),
				}),
				c.req.query(),
			);
			this.service.authorize(me, "transcript.read", id);
			const result = await this.service.catchUp.review(
				id,
				at,
				this.service.transcripts,
				me,
				c.req.raw.signal,
			);
			if (!result) throw new RpcError("not_found", "no such result");
			return c.json(result);
		});
		api.post("/catch-up/read", async (c) => {
			const me = who(c);
			this.service.authorize(me, "attention");
			const { id, at } = parse(
				z
					.object({
						id: z.string().min(1).max(1024),
						at: z.number().int().nonnegative(),
					})
					.strict(),
				await jsonBody(c),
			);
			this.service.catchUp.read(me.login, id, at);
			return c.json({ ok: true });
		});
		api.get("/attention", (c) => c.json(svc.attention(who(c))));
		api.get("/sessions/saved", async (c) => {
			const { q, scope } = parse(Q.saved, c.req.query());
			return c.json(await svc.searchSavedSessions(who(c), q, scope));
		});
		api.get("/recent", (c) => {
			const q = parse(Q.recent, c.req.query());
			return c.json(svc.recent(who(c), q.limit));
		});
		api.get("/agents", (c) => {
			const q = parse(Q.agents, c.req.query());
			return c.json(svc.agents(who(c), q));
		});
		const sharing = this.service.sharing;
		const homeSession = (id: string) => {
			const agent = this.service.registry.get(id);
			if (!agent)
				throw new RpcError("not_found", "No local session with that ID");
			return agent;
		};
		const sharingOwner = JSON.stringify([
			this.opts.rpId ?? this.opts.publicName ?? "local",
			this.opts.ownerId ?? this.opts.owner,
		]);
		sharing.homeOperator = sharingOwner;
		this.service.registry.localShared = (agent) =>
			sharing.visible(agent, sharingOwner)?.revision ?? 0;
		const sharedSession = (id: string, revision: number) => {
			const agent = this.service.registry.get(id);
			if (
				!agent ||
				agent.status === "gone" ||
				!sharing.visible(agent, sharingOwner, revision)
			)
				throw new RpcError("not_found", "No such shared session");
			return agent;
		};
		// The normal app reads the same tree and session shapes for a teammate.
		// This router has no fallback to the owner's routes.
		const teamLive = () =>
			this.service.registry
				.live(true)
				.filter((a) => a.status !== "gone" && sharing.visible(a, sharingOwner));
		const teamRow = (a: ReturnType<typeof homeSession>): AgentRow => {
			const revision = sharing.visible(a, sharingOwner)!.revision;
			const id = sharedAddress(a.id, revision);
			const r = svc.views.row(a);
			return {
				id,
				address: `${r.machineId}/${id}`,
				machineId: r.machineId,
				machine: r.machine,
				name: r.name,
				harness: r.harness,
				project: r.project,
				model: r.model,
				status: r.status,
				state: r.status === "gone" ? "offline" : r.status,
				stateSince: r.stateSince,
				needsYou: null,
				createdAt: r.createdAt,
				lastSeen: r.lastSeen,
				inbound: r.inbound,
				reach: r.reach,
				registered: r.registered,
				wake: r.wake,
				hasTranscript: r.hasTranscript,
				canStop: r.canStop,
				pid: null,
				cwd: null,
				branch: null,
				sessionId: null,
				activity: null,
				tags: [],
				shared: true,
				sharedRevision: revision,
			};
		};
		const teamRows = () => teamLive().map(teamRow);
		const teamViews = new Views({
			registry: this.service.registry,
			store: this.service.store,
			machineId: () => this.service.machineId,
			scopedRows: teamRows,
		});
		const target = (address: string, prompt = false) => {
			const parts = address.split(":");
			if (
				parts[0] !== "shared" ||
				parts.length !== (prompt ? 4 : 3) ||
				!/^[1-9]\d*$/.test(parts[1]!)
			)
				throw new RpcError("not_found", "No such shared session");
			const agent = sharedSession(decodeParam(parts[2]!), Number(parts[1]));
			return {
				agent,
				revision: Number(parts[1]),
				prompt: prompt ? decodeParam(parts[3]!) : "",
			};
		};
		const teamPrompt = (approval: Approval, revision: number): Approval => ({
			...approval,
			agentId: sharedAddress(approval.agentId, revision),
			requestId: sharedAddress(approval.agentId, revision, approval.requestId),
		});
		const getPrompt = (id: string) => {
			const t = target(id, true);
			const approval = this.service.approvals
				.recentFor(t.agent.id, 120000, t.agent)
				.find((p) => p.requestId === t.prompt);
			if (!approval) throw new RpcError("not_found", "No such approval");
			return { ...t, approval };
		};

		team.get("/tree", (c) =>
			c.json(teamViews.tree(parse(Q.tree, c.req.query()))),
		);
		team.get("/tree/:id/children", (c) =>
			c.json(
				teamViews.children(c.req.param("id"), parse(Q.children, c.req.query())),
			),
		);
		team.get("/agents", (c) =>
			c.json(teamViews.agents(parse(Q.agents, c.req.query()))),
		);
		team.get("/recent", (c) =>
			c.json(teamViews.recent(parse(Q.recent, c.req.query()).limit)),
		);
		team.get("/facets", (c) =>
			c.json(teamViews.facets(parse(Q.facets, c.req.query()))),
		);
		team.get("/search", (c) =>
			c.json(teamViews.search(parse(Q.search, c.req.query()).q)),
		);
		team.get("/agents/:id", (c) => {
			const id = c.req.param("id");
			if (id.startsWith("shared:")) return c.json(teamRow(target(id).agent));
			const agent = this.service.registry.get(id);
			if (
				!agent ||
				agent.status === "gone" ||
				!sharing.visible(agent, sharingOwner)
			)
				throw new RpcError("not_found", "No such shared session");
			return c.json(teamRow(agent));
		});
		team.get("/attention", (c) => {
			const items: AttentionItem[] = [];
			const recentApprovals: Approval[] = [];
			if (c.env.outer.get("session"))
				for (const a of teamLive()) {
					const row = teamRow(a);
					for (const prompt of this.service.approvals.recentFor(
						a.id,
						60000,
						a,
					)) {
						const approval = teamPrompt(prompt, row.sharedRevision!);
						if (prompt.state === "pending")
							items.push({
								id: approval.requestId,
								kind: "approval",
								agent: row,
								title: prompt.tool,
								createdAt: prompt.createdAt,
								approval,
							});
						else recentApprovals.push(approval);
					}
				}
			return c.json({ items, total: items.length, recentApprovals });
		});
		team.get("/agents/:id/transcript", async (c) => {
			requireSession(c.env.outer);
			const id = c.req.param("id");
			const a = target(id).agent;
			const q = parse(Q.transcript, c.req.query());
			const page = await this.service.transcripts.page(
				a.id,
				q.cursor ?? null,
				who(c.env.outer),
			);
			target(id);
			return c.json(page);
		});
		team.post("/send", async (c) => {
			requireSession(c.env.outer);
			const body = parse(SendBody, await jsonBody(c.env.outer));
			if (
				body.ids?.length !== 1 ||
				body.to ||
				body.resolveToken ||
				body.viaParent ||
				body.imageRefs ||
				body.forwardRefs
			)
				throw new RpcError("forbidden", "Select one shared session");
			const t = target(body.ids[0]!);
			const result = await svc.send(who(c.env.outer), {
				...body,
				...(body.clientId && {
					clientId: JSON.stringify([body.ids[0], body.clientId]),
				}),
				ids: [t.agent.id],
			});
			target(body.ids[0]!);
			if (result.dryRun)
				return c.json({ ...result, preview: [teamRow(t.agent)] });
			return c.json({
				...result,
				receipts: result.receipts.map((r) => ({ ...r, agentId: body.ids![0] })),
			});
		});
		team.post("/agents/:id/stop", async (c) => {
			requireSession(c.env.outer);
			const id = c.req.param("id");
			return c.json({
				...(await this.service.stopAgent(
					who(c.env.outer),
					target(id).agent.id,
				)),
				agentId: id,
			});
		});
		team.get("/approvals/:id", (c) => {
			requireSession(c.env.outer);
			const t = getPrompt(c.req.param("id"));
			return c.json(teamPrompt(t.approval, t.revision));
		});
		team.post("/approvals/:id/decide", async (c) => {
			requireSession(c.env.outer);
			const session = c.env.outer.get("session");
			const body = parse(DecideBody, await jsonBody(c.env.outer));
			const t = getPrompt(c.req.param("id"));
			const r = await this.service.approvals.decide(
				who(c.env.outer),
				this.relyingParty(),
				t.prompt,
				{ ...body, session },
			);
			return c.json({ ...r, approval: teamPrompt(r.approval, t.revision) });
		});
		team.get("/agents/:id/queue", async (c) => {
			requireSession(c.env.outer);
			const id = c.req.param("id");
			const a = target(id).agent;
			const q = await this.service.queue.list(who(c.env.outer), a.id);
			target(id);
			return c.json({
				agentId: id,
				items: q.items.map((item) => {
					const msg = this.service.store.getMessage(item.messageId);
					const name = item.mine
						? "You"
						: (msg && this.service.registry.messageFor(msg, a)?.fromName) ||
							"Agent";
					return {
						...item,
						agentId: id,
						from: { id: "", name },
						canEdit: false,
					};
				}),
			});
		});
		for (const action of ["withdraw", "promote"] as const)
			team.post(`/agents/:id/queue/:messageId/${action}`, async (c) => {
				requireSession(c.env.outer);
				const id = c.req.param("id");
				await this.service.acting.runShared(
					who(c.env.outer),
					`queue.${action}`,
					target(id).agent.id,
					{ messageId: c.req.param("messageId") },
					() => target(id),
				);
				return c.json({ ok: true, receipt: null });
			});
		for (const resource of ["modes", "commands"] as const)
			team.get(`/agents/:id/${resource}`, async (c) => {
				requireSession(c.env.outer);
				const id = c.req.param("id");
				const result = await this.service.controls[resource](
					target(id).agent.id,
					who(c.env.outer),
				);
				target(id);
				return c.json(result);
			});
		for (const [path, op, key] of [
			["mode", "agents.mode", "mode"],
			["command", "agents.command", "line"],
			["controls/plan", "agents.plan", "planId"],
		] as const)
			team.post(`/agents/:id/${path}`, async (c) => {
				requireSession(c.env.outer);
				const id = c.req.param("id");
				const params = parse(
					z.record(z.string(), z.string().max(4000)),
					await jsonBody(c.env.outer),
				);
				if (!params[key])
					throw new RpcError("bad_request", "Missing command parameter");
				return c.json(
					await this.service.acting.runShared(
						who(c.env.outer),
						op,
						target(id).agent.id,
						{ [key]: params[key] },
						() => target(id),
					),
				);
			});

		api.get("/shared", (c) =>
			c.json({
				sessions: this.service.registry.live(true).flatMap((agent) => {
					const state = sharing.visible(agent, sharingOwner);
					return state
						? [
								{
									id: agent.id,
									name: agent.name,
									harness: agent.harness,
									revision: state.revision,
								},
							]
						: [];
				}),
			}),
		);
		const rev = z.number().int().positive();
		api.get("/shared/:id/transcript", async (c) => {
			requireSession(c);
			const q = parse(
				z
					.object({
						revision: z.coerce.number().int().positive(),
						cursor: z.string().optional(),
					})
					.strict(),
				c.req.query(),
			);
			const id = c.req.param("id");
			sharedSession(id, q.revision);
			const page = await this.service.transcripts.page(
				id,
				q.cursor ?? null,
				who(c),
			);
			sharedSession(id, q.revision);
			return c.json(page);
		});
		api.post("/shared/:id/send", async (c) => {
			requireSession(c);
			const body = parse(
				z
					.object({
						body: z.string().min(1).max(LIMITS.maxBody),
						revision: rev,
					})
					.strict(),
				await jsonBody(c),
			);
			const agent = sharedSession(c.req.param("id"), body.revision);
			return c.json(
				await svc.send(who(c), { ids: [agent.id], body: body.body }),
			);
		});
		api.post("/shared/:id/stop", async (c) => {
			requireSession(c);
			const body = parse(
				z.object({ revision: rev }).strict(),
				await jsonBody(c),
			);
			return c.json(
				await this.service.stopAgent(
					who(c),
					sharedSession(c.req.param("id"), body.revision).id,
				),
			);
		});
		api.get("/shared/:id/approvals", (c) => {
			requireSession(c);
			const q = parse(
				z.object({ revision: z.coerce.number().int().positive() }).strict(),
				c.req.query(),
			);
			const agent = sharedSession(c.req.param("id"), q.revision);
			return c.json(this.service.approvals.recentFor(agent.id, 120_000, agent));
		});
		api.post("/shared/:id/approvals/:prompt", async (c) => {
			requireSession(c);
			const body = parse(
				DecideBody.extend({ revision: rev }),
				await jsonBody(c),
			);
			const agent = sharedSession(c.req.param("id"), body.revision);
			const id = c.req.param("prompt");
			if (
				!this.service.approvals
					.recentFor(agent.id, 120_000, agent)
					.some((a) => a.requestId === id)
			)
				throw new RpcError("not_found", "No such approval");
			return c.json(
				await this.service.approvals.decide(who(c), this.relyingParty(), id, {
					decision: body.decision,
					note: body.note,
					answer: body.answer,
					inputHash: body.inputHash,
					sessionRules: body.sessionRules,
					session: c.get("session"),
				}),
			);
		});
		api.get("/agents/:id/sharing", (c) => {
			const id = c.req.param("id");
			const url = this.service.registry.pool?.sharedSessionUrl?.(id);
			if (url) return c.json({ shared: true, url });
			const agent = this.service.registry.get(id);
			return c.json(
				agent && sharing.supported(agent)
					? sharing.get(agent, sharingOwner)
					: { available: false },
			);
		});
		api.get("/shared/:id/queue", async (c) => {
			requireSession(c);
			const id = c.req.param("id");
			const revision = parse(
				z.coerce.number().int().positive(),
				c.req.query("revision"),
			);
			sharedSession(id, revision);
			const result = await this.service.queue.list(who(c), id);
			const agent = sharedSession(id, revision);
			return c.json(
				result.items.map((item) => {
					const message = this.service.store.getMessage(item.messageId);
					const view =
						message && this.service.registry.messageFor(message, agent);
					return {
						messageId: item.messageId,
						name: item.mine ? "You" : view?.fromName,
						body: item.body,
						state: item.state,
						canWithdraw: item.canWithdraw,
						canPromote: item.canPromote,
					};
				}),
			);
		});
		api.get("/shared/:id/modes", async (c) => {
			requireSession(c);
			const revision = parse(
				z.coerce.number().int().positive(),
				c.req.query("revision"),
			);
			const id = c.req.param("id");
			sharedSession(id, revision);
			const modes = await this.service.controls.modes(id, who(c));
			sharedSession(id, revision);
			return c.json(modes);
		});
		api.post("/shared/:id/act", async (c) => {
			requireSession(c);
			const body = parse(
				z
					.object({
						revision: rev,
						op: z.enum(ACTING_OPS),
						params: z.record(z.string(), z.unknown()),
					})
					.strict(),
				await jsonBody(c),
			);
			const id = c.req.param("id");
			sharedSession(id, body.revision);
			return c.json(
				await this.service.acting.runShared(
					who(c),
					body.op,
					id,
					body.params,
					() => sharedSession(id, body.revision),
				),
			);
		});
		api.put("/agents/:id/sharing", async (c) => {
			requireSession(c);
			const change = parse(
				z
					.object({
						shared: z.boolean(),
						revision: z.number().int().nonnegative(),
					})
					.strict(),
				await jsonBody(c),
			);
			const agent = homeSession(c.req.param("id"));
			const state = sharing.change(
				agent,
				sharingOwner,
				change.shared,
				change.revision,
				principalLabel(who(c)),
			);
			if (state.revision !== change.revision)
				this.service.events.emit("agent", {
					action: "update",
					agent: this.service.registry.view(agent),
				});
			return c.json(state);
		});
		api.get("/agents/:id", async (c) =>
			c.json(
				await svc.agent(
					who(c),
					c.req.param("id").startsWith("shared:")
						? target(c.req.param("id")).agent.id
						: c.req.param("id"),
				),
			),
		);
		// Subagents: children of one agent, never in /agents.
		api.get("/agents/:id/subagents", async (c) => {
			this.service.authorize(who(c), "agents");
			return c.json(
				await this.service.subagents.list(
					c.req.param("id"),
					who(c),
					c.req.query("includeOlder") === "1",
				),
			);
		});
		api.get("/subagents/:id", async (c) => {
			this.service.authorize(who(c), "agents");
			return c.json(
				await this.service.subagents.get(c.req.param("id"), who(c)),
			);
		});
		// Stop: interrupt the agent's current turn (the session keeps running).
		// A remote agent's Stop is a relayed ceremony: options from its home
		// node, then the assertion, which the home node verifies.
		api.post("/agents/:id/stop/options", async (c) =>
			c.json(await this.service.stopOptions(who(c), c.req.param("id"))),
		);
		api.post("/agents/:id/stop", async (c) => {
			const body = parse(AssertionOnlyBody, await optionalJsonBody(c));
			return c.json(
				await this.service.stopAgent(who(c), c.req.param("id"), body.assertion),
			);
		});
		// Attachments: the manifest is the `attachments.upload` act (one
		// proof for every file); then each file's bytes, streamed.
		api.post("/agents/:id/attachments", async (c) => {
			const body = parse(AttachmentsBody, await jsonBody(c));
			return c.json(
				await this.service.acting.run(
					who(c),
					"attachments.upload",
					{ agent: c.req.param("id") },
					body.manifest,
					body.assertion,
				),
			);
		});
		api.get("/agents/:id/attachments/:upload/:index", async (c) => {
			c.header("Cache-Control", "no-store");
			const index = Number(c.req.param("index"));
			if (!Number.isInteger(index) || index < 0 || index > 99)
				throw new RpcError("bad_request", "index");
			return c.json(
				await this.service.attachments.progress(
					who(c),
					c.req.param("id"),
					c.req.param("upload").slice(0, 100),
					index,
				),
			);
		});
		api.put("/agents/:id/attachments/:upload/:index", async (c) => {
			const index = Number(c.req.param("index"));
			if (!Number.isInteger(index) || index < 0 || index > 99)
				throw new RpcError("bad_request", "index");
			const offsetHeader = c.req.header("Upload-Offset");
			if (offsetHeader !== undefined && !/^\d+$/.test(offsetHeader))
				throw new RpcError("bad_request", "invalid upload offset");
			const offset =
				offsetHeader === undefined ? undefined : Number(offsetHeader);
			if (offset !== undefined && !Number.isSafeInteger(offset))
				throw new RpcError("bad_request", "invalid upload offset");
			const lenHeader = c.req.header("content-length");
			if (lenHeader !== undefined && !/^\d+$/.test(lenHeader))
				throw new RpcError("bad_request", "invalid content-length");
			const length = lenHeader === undefined ? 0 : Number(lenHeader);
			if (length + (offset ?? 0) > ATTACH_LIMITS.fileBytes)
				throw new RpcError("too_large", "the file is over 25 MB");
			return c.json(
				await this.service.attachments.receive(
					who(c),
					c.req.param("id"),
					c.req.param("upload").slice(0, 100),
					index,
					c.req.raw.body,
					offset,
				),
			);
		});
		// The composer's `@` menu: files in the agent's folder (same rule as its transcript).
		api.get("/agents/:id/files", async (c) => {
			const q = parse(Q.files, c.req.query());
			const id = c.req.param("id");
			this.service.authorize(who(c), "transcript.read", id);
			return c.json(await this.service.files.search(id, q.q, who(c)));
		});
		// The file viewer: one folder, one file (same rule as the transcript).
		api.get("/agents/:id/files/tree", async (c) => {
			const q = parse(Q.fileTree, c.req.query());
			const id = c.req.param("id");
			this.service.authorize(who(c), "transcript.read", id);
			return c.json(await this.service.files.tree(id, q.path, who(c)));
		});
		// `raw=1`: an image file's bytes, served like transcript images.
		// `reveal=1`: a secret-looking file's text (the operator tapped Show).
		api.get("/agents/:id/files/content", async (c) => {
			const q = parse(Q.fileContent, c.req.query());
			const id = c.req.param("id");
			this.service.authorize(who(c), "transcript.read", id);
			if (!q.raw)
				return c.json(
					await this.service.files.read(id, q.path, who(c), q.reveal === "1"),
				);
			const image = await this.service.files.image(id, q.path, who(c));
			return c.body(new Uint8Array(image.data), 200, {
				"Content-Type": image.mediaType,
				"Content-Disposition": "inline",
				"X-Content-Type-Options": "nosniff",
				// Never active content, even if opened directly.
				"Content-Security-Policy": "sandbox; default-src 'none'",
			});
		});
		api.post("/agents/:id/files/write", async (c) => {
			const raw = await jsonBody(c);
			if (!raw || typeof raw !== "object" || Array.isArray(raw))
				throw new RpcError("bad_request", "the body must be an object");
			const { assertion, ...params } = raw as Record<string, unknown>;
			fileWriteParams(params);
			return c.json(
				await this.service.acting.run(
					who(c),
					"files.write",
					{ agent: c.req.param("id") },
					params,
					assertion,
				),
			);
		});
		// Acting ops on another machine (attachments, launch, git): its home
		// node's challenge for this exact act. The op's own route then sends
		// the assertion, which the home node verifies (src/service/acting.ts).
		api.post("/acting/options", async (c) => {
			const body = parse(ActingOptionsBody, await jsonBody(c));
			return c.json(
				await this.service.acting.options(
					who(c),
					body.op,
					{ agent: body.agent ?? null, machine: body.machine ?? null },
					body.params ?? null,
				),
			);
		});
		// Launch: start an agent in tmux on a machine (src/service/launch.ts).
		const launches = this.service.launches;
		api.post("/agents/launch", async (c) => {
			const body = parse(LaunchBody, await jsonBody(c));
			return c.json(
				await launches.launch(
					who(c),
					body.machine ?? null,
					body.params,
					body.assertion,
				),
			);
		});
		api.get("/launches/receipt", async (c) => {
			c.header("Cache-Control", "no-store");
			return c.json({
				launch: await launches.read(who(c), c.req.query("machine") ?? null, {
					op: "launch.receipt",
					nonce: c.req.query("nonce") ?? "",
				}),
			});
		});
		api.get("/launches/:id{.+}", async (c) => {
			const id = c.req.param("id");
			const held = launches.get(id);
			if (held && !held.reconnecting) return c.json(held);
			const slash = id.indexOf("/");
			if (slash < 0) throw new RpcError("not_found", `no launch ${id}`);
			return c.json(
				await launches.read(who(c), id.slice(0, slash), {
					op: "launch.status",
					id: id.slice(slash + 1),
				}),
			);
		});
		api.get("/machines/:m/projects", async (c) =>
			c.json(
				await launches.read(who(c), c.req.param("m"), { op: "launch.options" }),
			),
		);
		api.get("/launch/env-files", async (c) => {
			const cwd = c.req.query("cwd") ?? "";
			return c.json({
				envFiles: await this.service.launchEnvFiles(cwd, who(c)),
			});
		});
		api.get("/profiles", (c) => {
			this.service.authorize(who(c), "profiles.list");
			return c.json({ items: this.service.store.listProfiles() });
		});
		api.post("/profiles", async (c) => {
			this.service.authorize(who(c), "profiles.save");
			const body = parse(ProfileBody, await jsonBody(c));
			return c.json({
				profile: this.service.store.upsertProfile({
					...(body.id ? { id: body.id } : {}),
					name: body.name,
					harness: body.harness ?? null,
					model: body.model ?? null,
					effort: body.effort ?? null,
					mode: body.mode ?? null,
					worktree: body.worktree ?? false,
					copyEnv: body.copyEnv ?? true,
					tags: body.tags ?? [],
					promptPrefix: body.promptPrefix ?? null,
					setupCmd: body.setupCmd ?? null,
				}),
			});
		});
		api.patch("/profiles/:id", async (c) => {
			this.service.authorize(who(c), "profiles.save");
			const id = c.req.param("id");
			if (!this.service.store.getProfile(id))
				throw new RpcError("not_found", `No profile ${id}`);
			const body = parse(ProfileBody, await jsonBody(c));
			return c.json({
				profile: this.service.store.upsertProfile({
					id,
					name: body.name,
					harness: body.harness ?? null,
					model: body.model ?? null,
					effort: body.effort ?? null,
					mode: body.mode ?? null,
					worktree: body.worktree ?? false,
					copyEnv: body.copyEnv ?? true,
					tags: body.tags ?? [],
					promptPrefix: body.promptPrefix ?? null,
					setupCmd: body.setupCmd ?? null,
				}),
			});
		});
		api.delete("/profiles/:id", (c) => {
			this.service.authorize(who(c), "profiles.delete");
			const deleted = this.service.store.deleteProfile(c.req.param("id"));
			if (!deleted) throw new RpcError("not_found", "No such profile");
			return c.json({ ok: true });
		});
		api.get("/settings/control-policy", (c) => {
			this.service.authorize(who(c), "settings.control_policy");
			return c.json({
				policy: this.service.store.getAgentControlPolicy(),
			});
		});
		api.put("/settings/control-policy", async (c) => {
			this.service.authorize(who(c), "settings.control_policy");
			requireSession(c);
			const body = parse(ControlPolicyBody, await jsonBody(c));
			this.service.store.setAgentControlPolicy(body.policy);
			return c.json({ policy: body.policy });
		});
		api.get("/machines/:m/refs", async (c) => {
			const q = parse(LaunchRefsQuery, c.req.query());
			return c.json(
				await launches.read(who(c), c.req.param("m"), {
					op: "launch.refs",
					cwd: q.cwd,
				}),
			);
		});
		// Approvals: the passkey signs one prompt and one answer.
		const approvals = this.service.approvals;
		const auditRegisterFailure = (c: Context<Env>, e: unknown) =>
			approvals.audit(
				who(c),
				"passkeys.register",
				null,
				{ error: (e as Error).message },
				false,
			);
		api.get("/approvals/:id", (c) => {
			this.service.authorize(who(c), "attention");
			const a = approvals.get(c.req.param("id"));
			if (!a) throw new RpcError("not_found", "no such approval");
			return c.json(a);
		});
		api.post("/approvals/:id/options", async (c) => {
			const body = parse(ApprovalOptionsBody, await jsonBody(c));
			return c.json(
				await approvals.options(
					who(c),
					this.relyingParty(),
					c.req.param("id"),
					body.decision,
					{ note: body.note ?? null, answer: body.answer },
				),
			);
		});
		api.post("/approvals/:id/decide", async (c) => {
			const body = parse(DecideBody, await jsonBody(c));
			return c.json(
				await approvals.decide(who(c), this.relyingParty(), c.req.param("id"), {
					decision: body.decision,
					...(body.note !== undefined ? { note: body.note } : {}),
					...(body.answer !== undefined ? { answer: body.answer } : {}),
					assertion: body.assertion,
					...(body.assertion === undefined
						? {
								session: c.get("session"),
								inputHash: body.inputHash,
								sessionRules: body.sessionRules,
							}
						: {}),
				}),
			);
		});
		api.post("/passkeys/register/options", async (c) => {
			this.service.authorize(who(c), "passkeys.register");
			const body = parse(RegisterOptionsBody, await jsonBody(c));
			try {
				// Any device of the operator's (a known Tailscale identity, checked
				// above) may register: the passkey's user verification is the proof.
				const options = await approvals.passkeys.registrationOptions(
					who(c).login,
					this.relyingParty(),
					{ label: body.label, requester: requesterOf(who(c)) },
				);
				return c.json({ options });
			} catch (e) {
				auditRegisterFailure(c, e);
				throw e;
			}
		});
		api.post("/passkeys/register/verify", async (c) => {
			this.service.authorize(who(c), "passkeys.register");
			const body = parse(RegisterVerifyBody, await jsonBody(c));
			try {
				const info = await approvals.passkeys.verifyRegistration(
					who(c).login,
					this.relyingParty(),
					body.response,
				);
				approvals.passkeyAdded(who(c), info);
				// Registering took Face ID / Touch ID: that proves presence, so
				// the browser is proven at once (no second prompt).
				const me = who(c);
				const r = this.service.userSessions.issue(
					me.login,
					info.label,
					sessionDevice(me),
				);
				auditSessionStart(me, r.session, `${r.session.device} · registered`);
				return c.json({ ...info, ...r });
			} catch (e) {
				auditRegisterFailure(c, e);
				throw e;
			}
		});
		// Web Push: this node's VAPID key and the browser's subscription.
		api.get("/push/key", async (c) =>
			c.json({ publicKey: await this.service.push.publicKey(who(c)) }),
		);
		api.post("/push/subscribe", async (c) => {
			const body = parse(PushSubscribeBody, await jsonBody(c));
			// Subscribing takes a passkey session (it is then never evicted by others).
			requireSession(c);
			this.service.push.subscribe(who(c), body, { passkeySession: true });
			return c.json({ ok: true });
		});
		api.post("/push/unsubscribe", async (c) => {
			// Turning notifications off (also the security-notice channel) takes a passkey session.
			requireSession(c);
			const body = parse(PushUnsubscribeBody, await jsonBody(c));
			this.service.push.unsubscribe(who(c), body.endpoint);
			return c.json({ ok: true });
		});
		// The agent a finish/fail notification was about (its payload has a token).
		api.get("/push/turns/:ref", (c) =>
			c.json(this.service.push.turnAgent(who(c), c.req.param("ref"))),
		);
		// Finish/fail settings of this browser's subscription (read, or change).
		api.post("/push/settings", async (c) => {
			const body = parse(PushSettingsBody, await jsonBody(c));
			return c.json(this.service.push.settings(who(c), body));
		});
		api.get("/passkeys", (c) =>
			c.json({ items: approvals.listPasskeys(who(c)) }),
		);
		api.post("/passkeys/:id/remove", (c) => {
			if (!approvals.removePasskey(who(c), c.req.param("id")))
				throw new RpcError("not_found", "no such passkey");
			return c.json({ ok: true });
		});
		// History newest first; `cursor` from the last page, null once the start is reached.
		// Subscribe (`session`) before paging; merge by event id. `stream`
		// subscribes that event stream here, before the page is read.
		api.get("/agents/:id/transcript", async (c) => {
			const q = parse(Q.transcript, c.req.query());
			const id = c.req.param("id");
			this.service.authorize(who(c), "transcript.read", id);
			if (q.stream && !q.cursor) {
				this.service.authorize(who(c), "subscribe");
				this.hub.watchSession(q.stream, who(c).login, id);
			}
			return c.json(
				await this.service.transcripts.page(id, q.cursor ?? null, who(c)),
			);
		});
		// Image bytes by the `images[].url` of a transcript event. Immutable by id.
		api.get("/agents/:id/transcript/images/:imageId", async (c) => {
			const id = c.req.param("id");
			this.service.authorize(who(c), "transcript.read", id);
			const image = await this.service.transcripts.image(
				id,
				c.req.param("imageId"),
				who(c),
			);
			c.set("cacheControl", "private, max-age=3600");
			return c.body(new Uint8Array(image.data), 200, {
				"Content-Type": image.mediaType,
				"Content-Disposition": "inline",
				"X-Content-Type-Options": "nosniff",
				// Never active content, even if opened directly.
				"Content-Security-Policy": "sandbox; default-src 'none'",
			});
		});
		// What the agent's git worktree has dirty (same rule as its transcript).
		api.get("/agents/:id/changes", async (c) => {
			const q = parse(Q.changes, c.req.query());
			const id = c.req.param("id");
			this.service.authorize(who(c), "transcript.read", id);
			return c.json(
				await this.service.changes.summary(
					id,
					q.mode,
					who(c),
					"user",
					q.cursor,
				),
			);
		});
		// `inspect_agent` for the app: one size-capped view of any agent's work.
		api.get("/agents/:id/inspect", async (c) => {
			const id = c.req.param("id");
			this.service.authorize(who(c), "agents.inspect", id);
			const q = c.req.query();
			if (q.view === "files")
				throw new RpcError(
					"bad_request",
					"view=files writes files on this machine for an agent; read the transcript and changes in the app",
				);
			return c.json(
				await this.service.inspector.inspect(
					who(c),
					id,
					inspectInput({
						view: q.view,
						...(q.turns ? { turns: q.turns } : {}),
						since: q.since,
						refresh: q.refresh === "1",
						note: q.note,
					}),
				),
			);
		});
		// One changed file's unified diff; only paths the summary lists.
		api.get("/agents/:id/changes/file", async (c) => {
			const q = parse(Q.changeFile, c.req.query());
			const id = c.req.param("id");
			this.service.authorize(who(c), "transcript.read", id);
			return c.json(
				await this.service.changes.file(id, q.mode, q.path, who(c), q.cursor),
			);
		});
		// Git actions on the agent's worktree (src/service/git.ts). Reads
		// follow the diff viewer's rule; commit, push and PR are acting ops.
		api.get("/agents/:id/git/status", async (c) => {
			const id = c.req.param("id");
			this.service.authorize(who(c), "transcript.read", id);
			return c.json(await this.service.git.status(id, who(c)));
		});
		api.get("/agents/:id/git/pr", async (c) => {
			const id = c.req.param("id");
			this.service.authorize(who(c), "transcript.read", id);
			return c.json(await this.service.git.pr(id, who(c)));
		});
		// Modes and slash commands (src/service/controls.ts): reads follow the
		// transcript's rule; switching and running are acting ops.
		api.get("/agents/:id/modes", async (c) => {
			const id = c.req.param("id");
			this.service.authorize(who(c), "transcript.read", id);
			return c.json(await this.service.controls.modes(id, who(c)));
		});
		api.get("/agents/:id/commands", async (c) => {
			const id = c.req.param("id");
			this.service.authorize(who(c), "transcript.read", id);
			return c.json(await this.service.controls.commands(id, who(c)));
		});
		for (const [path, op, key] of [
			["mode", "agents.mode", "mode"],
			["command", "agents.command", "line"],
			["controls/plan", "agents.plan", "planId"],
		] as const)
			api.post(`/agents/:id/${path}`, async (c) => {
				const raw = await jsonBody(c);
				if (!raw || typeof raw !== "object" || Array.isArray(raw))
					throw new RpcError("bad_request", "the body must be an object");
				const { assertion, ...rest } = raw as Record<string, unknown>;
				const value = rest[key];
				if (typeof value !== "string" || value.length > 4000)
					throw new RpcError("bad_request", `${key} must be a string`);
				// Only the one field goes on: a remote proof covers exactly it.
				return c.json(
					await this.service.acting.run(
						who(c),
						op,
						{ agent: c.req.param("id") },
						{ [key]: value },
						assertion,
					),
				);
			});
		api.get("/agents/:id/scripts", async (c) =>
			c.json(await this.service.agentScripts(c.req.param("id"), who(c))),
		);
		api.post("/agents/:id/scripts/run", async (c) => {
			const body = parse(ScriptRunBody, await jsonBody(c));
			return c.json(
				await this.service.acting.run(
					who(c),
					"scripts.run",
					{ agent: c.req.param("id") },
					{ scriptId: body.scriptId },
					body.assertion,
				),
			);
		});
		api.post("/agents/:id/fork", async (c) => {
			const body = parse(ForkBody, await jsonBody(c));
			const { assertion, ...params } = body;
			return c.json(
				await this.service.acting.run(
					who(c),
					"agents.fork",
					{ agent: c.req.param("id") },
					params,
					assertion,
				),
			);
		});
		api.post("/agents/:id/archive", async (c) => {
			const body = parse(AssertionOnlyBody, await optionalJsonBody(c));
			return c.json(
				await this.service.acting.run(
					who(c),
					"agents.archive",
					{ agent: c.req.param("id") },
					{ unarchive: false },
					body.assertion,
				),
			);
		});
		api.post("/agents/:id/unarchive", async (c) => {
			const body = parse(AssertionOnlyBody, await optionalJsonBody(c));
			return c.json(
				await this.service.acting.run(
					who(c),
					"agents.archive",
					{ agent: c.req.param("id") },
					{ unarchive: true },
					body.assertion,
				),
			);
		});
		api.get("/agents/:id/checkpoints", (c) =>
			c.json(this.service.agentCheckpoints(c.req.param("id"), who(c))),
		);
		api.post("/agents/:id/checkpoints", async (c) => {
			const body = parse(CheckpointCreateBody, await optionalJsonBody(c));
			const { assertion, ...params } = body;
			return c.json(
				await this.service.acting.run(
					who(c),
					"checkpoints.create",
					{ agent: c.req.param("id") },
					params,
					assertion,
				),
			);
		});
		api.post("/agents/:id/checkpoints/:cpId/restore", async (c) => {
			const body = parse(AssertionOnlyBody, await optionalJsonBody(c));
			return c.json(
				await this.service.acting.run(
					who(c),
					"checkpoints.restore",
					{ agent: c.req.param("id") },
					{ ref: c.req.param("cpId") },
					body.assertion,
				),
			);
		});
		api.get("/agents/:id/commits", (c) =>
			c.json(this.service.agentCommits(c.req.param("id"), who(c))),
		);
		api.get("/git/why", async (c) => {
			const q = parse(WhyQuery, c.req.query());
			return c.json(await this.service.gitWhy(q.sha, q.repoRoot, who(c)));
		});
		api.get("/fleet", async (c) =>
			c.json(await this.service.fleetStatus(who(c))),
		);
		api.post("/agents/:id/terminals", async (c) => {
			const body = parse(TerminalOpenBody, await optionalJsonBody(c));
			const { assertion, ...params } = body;
			return c.json(
				await this.service.openTerminal(
					who(c),
					c.req.param("id"),
					params,
					assertion,
				),
			);
		});
		api.get("/terminals", async (c) =>
			c.json({ items: await this.service.listTerminals(who(c)) }),
		);
		api.get("/terminals/:termId/stream", (c) => {
			const termId = decodeParam(c.req.param("termId"));
			const body = this.service.streamTerminal(
				who(c),
				termId,
				c.req.raw.signal,
			);
			return new Response(body, {
				headers: {
					"Content-Type": "text/event-stream; charset=utf-8",
					"Cache-Control": "no-cache",
					"X-Accel-Buffering": "no",
				},
			});
		});
		api.post("/terminals/:termId/input", async (c) => {
			const termId = decodeParam(c.req.param("termId"));
			const body = parse(TerminalInputBody, await jsonBody(c));
			return c.json(
				await this.service.writeTerminal(who(c), termId, body.data),
			);
		});
		api.post("/terminals/:termId/resize", async (c) => {
			const termId = decodeParam(c.req.param("termId"));
			const body = parse(TerminalResizeBody, await jsonBody(c));
			return c.json(
				await this.service.resizeTerminal(who(c), termId, body.cols, body.rows),
			);
		});
		api.delete("/terminals/:termId", async (c) => {
			const termId = decodeParam(c.req.param("termId"));
			return c.json(await this.service.closeTerminal(who(c), termId));
		});
		api.get("/rooms", (c) => {
			const all = c.req.query("archived") === "1";
			return c.json(this.service.listRooms(who(c), all));
		});
		api.post("/rooms", async (c) => {
			const body = parse(RoomCreateBody, await jsonBody(c));
			return c.json(await this.service.createRoom(who(c), body));
		});
		api.post("/rooms/committee", async (c) => {
			const body = parse(CommitteeBody, await jsonBody(c));
			return c.json(await this.service.startCommittee(who(c), body));
		});
		api.post("/rooms/advisor", async (c) => {
			const body = parse(AdvisorBody, await jsonBody(c));
			return c.json(await this.service.startAdvisor(who(c), body));
		});
		api.get("/rooms/:slug", (c) => {
			const sinceRaw = c.req.query("sinceSeq");
			const limitRaw = c.req.query("limit");
			const sinceSeq = sinceRaw !== undefined ? Number(sinceRaw) : undefined;
			const limit = limitRaw !== undefined ? Number(limitRaw) : undefined;
			return c.json(
				this.service.getRoom(who(c), c.req.param("slug"), {
					...(Number.isFinite(sinceSeq) ? { sinceSeq } : {}),
					...(Number.isFinite(limit) ? { limit } : {}),
				}),
			);
		});
		api.post("/rooms/:slug/messages", async (c) => {
			const body = parse(RoomMessageBody, await jsonBody(c));
			return c.json(
				await this.service.postRoomMessage(who(c), c.req.param("slug"), body),
			);
		});
		api.post("/rooms/:slug/members", async (c) => {
			const body = parse(RoomMemberBody, await jsonBody(c));
			return c.json(
				await this.service.joinRoom(
					who(c),
					c.req.param("slug"),
					body.member,
					body.role,
				),
			);
		});
		api.delete("/rooms/:slug/members/:memberId", (c) => {
			const memberId = decodeParam(c.req.param("memberId"));
			return c.json(
				this.service.leaveRoom(who(c), c.req.param("slug"), memberId),
			);
		});
		api.post("/rooms/:slug/messages/:msgId/pin", async (c) => {
			const body = parse(RoomPinBody, await optionalJsonBody(c));
			return c.json(
				this.service.pinRoomMessage(
					who(c),
					c.req.param("slug"),
					c.req.param("msgId"),
					body.pinned,
				),
			);
		});
		api.post("/rooms/:slug/archive", async (c) => {
			const body = parse(RoomArchiveBody, await optionalJsonBody(c));
			return c.json(
				this.service.archiveRoom(who(c), c.req.param("slug"), body.archived),
			);
		});
		api.get("/agents/:id/issue", async (c) => {
			const id = c.req.param("id");
			this.service.authorize(who(c), "transcript.read", id);
			return c.json(await this.service.issues.details(id, who(c)));
		});
		for (const [path, op, check] of [
			["commit", "git.commit", commitParams],
			["push", "git.push", pushParams],
			["pr", "git.pr", prParams],
			["merge", "git.merge", mergeParams],
		] as const)
			api.post(`/agents/:id/git/${path}`, async (c) => {
				const raw = await jsonBody(c);
				if (!raw || typeof raw !== "object" || Array.isArray(raw))
					throw new RpcError("bad_request", "the body must be an object");
				// The params go on exactly as sent: a remote proof covers them.
				const { assertion, ...params } = raw as Record<string, unknown>;
				check(params);
				return c.json(
					await this.service.acting.run(
						who(c),
						op,
						{ agent: c.req.param("id") },
						params,
						assertion,
					),
				);
			});
		api.post("/agents/:id/git/suggest", async (c) => {
			const id = c.req.param("id");
			this.service.authorize(who(c), "transcript.read", id);
			const body = parse(
				z.object({
					kind: z.enum(["commit", "pr"]),
					files: z.array(z.string().max(4096)).max(500).optional(),
				}),
				await jsonBody(c),
			);
			return c.json(await this.service.suggestGit(who(c), id, body));
		});
		// PR review (src/service/pr-review.ts): reads follow the diff viewer's
		// rule; a line comment, reply, resolve and review are acting ops.
		api.get("/agents/:id/git/review", async (c) => {
			const id = c.req.param("id");
			this.service.authorize(who(c), "transcript.read", id);
			return c.json(await this.service.prReview.review(id, who(c)));
		});
		api.get("/agents/:id/git/review/file", async (c) => {
			const q = parse(
				z.object({ path: z.string().min(1).max(4096) }),
				c.req.query(),
			);
			const id = c.req.param("id");
			this.service.authorize(who(c), "transcript.read", id);
			return c.json(await this.service.prReview.file(id, q.path, who(c)));
		});
		for (const [path, op, check] of [
			["comment", "git.comment", commentParams],
			["reply", "git.reply", replyParams],
			["resolve", "git.resolve", resolveParams],
			["review", "git.review", reviewParams],
		] as const)
			api.post(`/agents/:id/git/${path}`, async (c) => {
				const raw = await jsonBody(c);
				if (!raw || typeof raw !== "object" || Array.isArray(raw))
					throw new RpcError("bad_request", "the body must be an object");
				// The params go on exactly as sent: a remote proof covers them.
				const { assertion, ...params } = raw as Record<string, unknown>;
				check(params);
				return c.json(
					await this.service.acting.run(
						who(c),
						op,
						{ agent: c.req.param("id") },
						params,
						assertion,
					),
				);
			});
		// The queue strip (src/service/queue.ts): what has not reached an agent's
		// conversation yet. The operator's own messages act as a send does;
		// anyone else's are acting ops (Prove Human, or the home node's check).
		api.get("/agents/:id/queue", async (c) =>
			c.json(await this.service.queue.list(who(c), c.req.param("id"))),
		);
		for (const action of ["withdraw", "promote", "edit"] as const)
			api.post(`/agents/:id/queue/:messageId/${action}`, async (c) => {
				const raw = await jsonBody(c);
				if (!raw || typeof raw !== "object" || Array.isArray(raw))
					throw new RpcError("bad_request", "the body must be an object");
				const { assertion, body } = raw as Record<string, unknown>;
				if (body !== undefined && typeof body !== "string")
					throw new RpcError("bad_request", "`body` must be a string");
				// As for a send: a session this daemon no longer knows is refused.
				if (
					/^Bearer\s+\S+$/i.test(c.req.header("authorization") ?? "") &&
					!c.get("session")
				)
					requireSession(c);
				return c.json(
					await this.service.queue.act(
						who(c),
						c.req.param("id"),
						c.req.param("messageId"),
						action,
						{
							...(body !== undefined ? { body } : {}),
							...(assertion !== undefined ? { assertion } : {}),
						},
					),
				);
			});
		api.get("/facets", (c) => {
			const q = parse(Q.facets, c.req.query());
			return c.json(svc.facets(who(c), q));
		});
		api.get("/search", (c) => {
			const q = parse(Q.search, c.req.query());
			return c.json(svc.search(who(c), q.q));
		});
		// Message search: transcript text, so the transcript.read rule; the
		// pool answers in parallel.
		api.get("/search/messages", async (c) => {
			const q = parse(Q.searchMessages, c.req.query());
			this.service.authorize(who(c), "transcript.read", q.agent);
			if (q.saved) {
				if (q.agent)
					throw new RpcError(
						"bad_request",
						"Search saved messages or one conversation",
					);
				return c.json(
					await this.service.messages.savedAcrossPool(
						q.q,
						who(c),
						q.limit,
						c.req.raw.signal,
						q.cursor,
					),
				);
			}
			return c.json(
				await this.service.messages.search(q.q, who(c), {
					limit: q.limit,
					...(q.agent ? { agent: q.agent } : {}),
					...(q.cursor ? { cursor: q.cursor } : {}),
				}),
			);
		});
		api.post("/send", async (c) => {
			const body = parse(SendBody, await jsonBody(c));
			// A real send that names a session the daemon no longer knows (expired,
			// revoked) is refused, never silently sent unverified: the app proves
			// again first.
			if (
				!body.dryRun &&
				/^Bearer\s+\S+$/i.test(c.req.header("authorization") ?? "") &&
				!c.get("session")
			)
				requireSession(c);
			return c.json(await svc.send(who(c), body));
		});
		api.get("/hosted", async (c) =>
			c.json(
				await this.service.hostedTasks(who(c), c.req.query("refresh") === "1"),
			),
		);
		api.get("/hosted/:provider/tasks/:id", async (c) => {
			c.header("Cache-Control", "no-store");
			return c.json(
				await this.service.hostedTask(
					who(c),
					c.req.param("provider"),
					c.req.param("id"),
					c.req.query("machine"),
				),
			);
		});
		api.get("/hosted/:provider/older", async (c) => {
			c.header("Cache-Control", "no-store");
			return c.json(
				await this.service.olderHostedTasks(who(c), {
					provider: c.req.param("provider"),
					machine: c.req.query("machine"),
					cursor: c.req.query("cursor"),
				}),
			);
		});
		api.post("/hosted", async (c) => {
			const body = parse(LaunchBody, await jsonBody(c));
			parse(hostedRequest, body.params);
			return c.json(
				await this.service.acting.run(
					who(c),
					"hosted.write",
					{ machine: body.machine ?? null },
					body.params,
					body.assertion,
				),
			);
		});
		// Token usage across the pool, priced here ("API estimate").
		api.get("/usage", async (c) => {
			const q = parse(Q.usage, c.req.query());
			this.service.authorize(who(c), "usage");
			if (q.refresh === "1") {
				const scan = this.service.usage.scanner.scan();
				let timer: ReturnType<typeof setTimeout> | undefined;
				await Promise.race([
					scan.catch(() => {}),
					new Promise((r) => {
						timer = setTimeout(r, USAGE_REFRESH_WAIT_MS);
					}),
				]);
				clearTimeout(timer);
			}
			return c.json(await this.service.usageReport(q.period, q.tz, who(c)));
		});
		api.get("/agents/:id/usage", async (c) =>
			c.json(await this.service.agentUsage(c.req.param("id"), who(c))),
		);
		// Edit a model's price (or drop the edit): used for every machine's tokens.
		api.put("/usage/prices", async (c) => {
			this.service.authorize(who(c), "usage");
			const body = parse(UsagePriceBody, await jsonBody(c));
			return c.json({
				prices: this.service.usage.setPrice(body.model, body.price),
			});
		});
		// Diagnostics: the pool at once, then each machine's `pulsar doctor`
		// report, run by its own daemon (read-only; the app asks in parallel).
		// App load errors the app reports about itself (web/public/boot.js):
		// one daemon.log line each, the last few for doctor. Rate limited.
		api.post(
			"/client-errors",
			bodyLimit({
				maxSize: CLIENT_ERROR_MAX_BYTES,
				onError: (c) =>
					c.json(
						{ error: { code: "too_large", message: "the report is too big" } },
						413,
					),
			}),
			async (c) => {
				const report = parseClientError(await c.req.text());
				if (!report) throw new RpcError("bad_request", "not a load report");
				if (!this.service.clientErrors.add(report))
					throw new RpcError("rate_limited", "too many load reports");
				daemonLog(clientErrorLine(report));
				return c.body(null, 204);
			},
		);
		api.get("/diagnostics", (c) =>
			c.json(this.service.diagnosticsList(who(c))),
		);
		api.get("/diagnostics/:machine", async (c) => {
			const q = parse(Q.diagnostics, c.req.query());
			const machine = c.req.param("machine");
			if (machine.length > 200) throw new RpcError("bad_request", "machine");
			return c.json(
				await this.service.machineDiagnostics(
					who(c),
					machine,
					q.refresh === "1",
				),
			);
		});
		// Plan usage limits (this node's and the peers' last readings) and when to warn.
		api.get("/usage/limits", (c) => {
			this.service.authorize(who(c), "usage");
			return c.json(this.service.usage.limitsView(this.service.machineId));
		});
		api.put("/usage/limits", async (c) => {
			this.service.authorize(who(c), "usage");
			const body = parse(LimitSettingsBody, await jsonBody(c));
			this.service.usage.limits.setSettings(body);
			return c.json(this.service.usage.limitsView(this.service.machineId));
		});
		api.get("/messages/:id/receipts", (c) => {
			const q = parse(Q.receipts, c.req.query());
			const offset = decodeCursor(q.cursor);
			const r = svc.receipts(who(c), c.req.param("id"), {
				...(q.state ? { state: q.state } : {}),
				offset,
				limit: q.limit,
			});
			const next = offset + r.items.length;
			return c.json({
				...r,
				nextCursor: next < r.total ? encodeCursor(next) : null,
			});
		});
		api.get("/settings/integrations", async (c) => {
			this.service.authorize(who(c), "settings.integrations.read");
			return c.json(await this.service.integrationsStatus());
		});
		api.post("/settings/integrations", async (c) => {
			const raw = await jsonBody(c);
			if (!raw || typeof raw !== "object" || Array.isArray(raw))
				throw new RpcError("bad_request", "the body must be an object");
			const { assertion, ...params } = raw as Record<string, unknown>;
			return c.json(
				await this.service.acting.run(
					who(c),
					"settings.integrations",
					{},
					params,
					assertion,
				),
			);
		});
		api.get("/settings/guardrails", (c) => {
			this.service.authorize(who(c), "guardrails.list");
			return c.json({ rules: this.service.guardrails.list() });
		});
		api.put("/settings/guardrails", async (c) => {
			const raw = await jsonBody(c);
			if (!raw || typeof raw !== "object" || Array.isArray(raw))
				throw new RpcError("bad_request", "the body must be an object");
			const { assertion, ...params } = raw as Record<string, unknown>;
			return c.json(
				await this.service.acting.run(
					who(c),
					"settings.guardrails",
					{},
					params,
					assertion,
				),
			);
		});
		api.get("/hitl", (c) => {
			this.service.authorize(who(c), "hitl.list");
			const statusRaw = c.req.query("status");
			const status =
				statusRaw === "pending" ||
				statusRaw === "answered" ||
				statusRaw === "dismissed" ||
				statusRaw === "expired"
					? statusRaw
					: undefined;
			const agentId = c.req.query("agentId") || undefined;
			return c.json({ items: this.service.hitl.list({ status, agentId }) });
		});
		api.get("/hitl/:id/visual", (c) => {
			this.service.authorize(who(c), "hitl.get");
			const id = c.req.param("id");
			const req = this.service.hitl.get(id);
			if (!req) throw new RpcError("not_found", `No HITL request ${id}.`);
			const html = this.service.hitl.renderVisualHtml(req);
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
		});
		api.post("/hitl/:id/respond", async (c) => {
			const raw = await optionalJsonBody(c);
			if (!raw || typeof raw !== "object" || Array.isArray(raw))
				throw new RpcError("bad_request", "the body must be an object");
			const { assertion, ...params } = raw as Record<string, unknown>;
			return c.json(
				await this.service.acting.run(
					who(c),
					"hitl.respond",
					{},
					{ id: c.req.param("id"), ...params },
					assertion,
				),
			);
		});
		api.post("/hitl/:id/secret", async (c) => {
			const raw = await jsonBody(c);
			if (!raw || typeof raw !== "object" || Array.isArray(raw))
				throw new RpcError("bad_request", "the body must be an object");
			const body = raw as Record<string, unknown>;
			const value = typeof body.value === "string" ? body.value : "";
			if (!value.trim()) {
				throw new RpcError("bad_request", "Secret value cannot be empty.");
			}
			const id = c.req.param("id");
			// Passkey verification & audit receive ONLY { id } — never the plaintext secret.
			await this.service.acting.run(
				who(c),
				"secrets.release",
				{},
				{ id },
				body.assertion,
			);
			return c.json(
				await this.service.releaseHitlSecretFromApp(who(c), id, value),
			);
		});
		api.get("/forges/issues", async (c) => {
			this.service.authorize(who(c), "forges.issues");
			const q = c.req.query();
			const prov =
				q.provider === "github" ||
				q.provider === "gitlab" ||
				q.provider === "linear" ||
				q.provider === "jira"
					? q.provider
					: "all";
			return c.json(
				await listForgeIssues({
					...(q.cwd ? { cwd: q.cwd } : {}),
					provider: prov,
					...(q.query ? { query: q.query } : {}),
					...(q.limit ? { limit: Number(q.limit) || 20 } : {}),
				}),
			);
		});
		// Bus Task Lanes, Durable Workflows & Cron/Heartbeat Schedules.
		api.get("/lanes", (c) => {
			this.service.authorize(who(c), "lanes.list");
			const includeArchived = c.req.query("archived") === "1";
			return c.json({ items: this.service.lanes.list({ includeArchived }) });
		});
		api.get("/lanes/:slug", (c) => {
			this.service.authorize(who(c), "lanes.get");
			const d = this.service.lanes.get(c.req.param("slug"));
			if (!d)
				throw new RpcError("not_found", `No lane lane:${c.req.param("slug")}.`);
			return c.json(d);
		});
		api.post("/lanes", async (c) => {
			const { assertion, ...params } = parse(LaneCreateBody, await jsonBody(c));
			return c.json(
				await this.service.acting.run(
					who(c),
					"lanes.manage",
					{},
					{ ...params, action: "create" },
					assertion,
				),
			);
		});
		api.post("/lanes/:slug/tasks", async (c) => {
			const { assertion, ...params } = parse(LaneTasksBody, await jsonBody(c));
			return c.json(
				await this.service.acting.run(
					who(c),
					"lanes.manage",
					{},
					{ ...params, action: "add_tasks", slug: c.req.param("slug") },
					assertion,
				),
			);
		});
		api.post("/lanes/:slug/claim", async (c) => {
			const raw = await optionalJsonBody(c);
			if (!raw || typeof raw !== "object" || Array.isArray(raw))
				throw new RpcError("bad_request", "the body must be an object");
			const { assertion, ...params } = raw as Record<string, unknown>;
			return c.json(
				await this.service.acting.run(
					who(c),
					"lanes.manage",
					{},
					{ ...params, action: "claim", slug: c.req.param("slug") },
					assertion,
				),
			);
		});
		api.post("/lanes/tasks/:taskId/action", async (c) => {
			const raw = (await jsonBody(c)) as Record<string, unknown>;
			if (!raw || typeof raw !== "object" || Array.isArray(raw))
				throw new RpcError("bad_request", "body must be an object");
			const { assertion, ...params } = raw;
			return c.json(
				await this.service.acting.run(
					who(c),
					"lanes.manage",
					{},
					{ taskId: c.req.param("taskId"), ...params },
					assertion,
				),
			);
		});
		api.get("/schedules", (c) => {
			this.service.authorize(who(c), "schedules.list");
			return c.json({ items: this.service.schedules.list() });
		});
		api.get("/schedules/:id", (c) => {
			this.service.authorize(who(c), "schedules.get");
			const s = this.service.schedules.get(c.req.param("id"));
			if (!s)
				throw new RpcError("not_found", `No schedule ${c.req.param("id")}.`);
			return c.json({ schedule: s });
		});
		api.get("/schedules/:id/runs", (c) => {
			this.service.authorize(who(c), "schedules.runs");
			return c.json({ items: this.service.schedules.runs(c.req.param("id")) });
		});
		api.post("/schedules", async (c) => {
			const { assertion, ...params } = parse(
				ScheduleCreateBody,
				await jsonBody(c),
			);
			return c.json(
				await this.service.acting.run(
					who(c),
					"schedules.manage",
					{},
					{ ...params, action: "create" },
					assertion,
				),
			);
		});
		api.patch("/schedules/:id", async (c) => {
			const { assertion, ...params } = parse(
				ScheduleUpdateBody,
				await jsonBody(c),
			);
			return c.json(
				await this.service.acting.run(
					who(c),
					"schedules.manage",
					{},
					{ action: "update", id: c.req.param("id"), ...params },
					assertion,
				),
			);
		});
		api.post("/schedules/:id/action", async (c) => {
			const raw = (await jsonBody(c)) as Record<string, unknown>;
			if (!raw || typeof raw !== "object" || Array.isArray(raw))
				throw new RpcError("bad_request", "body must be an object");
			const { assertion, ...params } = raw;
			return c.json(
				await this.service.acting.run(
					who(c),
					"schedules.manage",
					{},
					{ id: c.req.param("id"), ...params },
					assertion,
				),
			);
		});
		api.delete("/schedules/:id", async (c) => {
			const body = parse(AssertionOnlyBody, await optionalJsonBody(c));
			return c.json(
				await this.service.acting.run(
					who(c),
					"schedules.manage",
					{},
					{ action: "delete", id: c.req.param("id") },
					body.assertion,
				),
			);
		});
		api.get("/workflows", async (c) => {
			this.service.authorize(who(c), "workflows.list");
			return c.json({ items: await this.service.workflows.list() });
		});
		api.get("/workflows/runs", (c) => {
			this.service.authorize(who(c), "workflows.runs");
			const name = c.req.query("name") || undefined;
			return c.json({ items: this.service.workflows.runs(name) });
		});
		api.post("/workflows", async (c) => {
			const raw = await jsonBody(c);
			if (!raw || typeof raw !== "object" || Array.isArray(raw))
				throw new RpcError("bad_request", "the body must be an object");
			const { assertion, ...params } = raw as Record<string, unknown>;
			return c.json(
				await this.service.acting.run(
					who(c),
					"workflows.manage",
					{},
					{ action: "save", ...params },
					assertion,
				),
			);
		});
		api.post("/workflows/:name/run", async (c) => {
			const raw = await optionalJsonBody(c);
			if (!raw || typeof raw !== "object" || Array.isArray(raw))
				throw new RpcError("bad_request", "the body must be an object");
			const { assertion, ...params } = raw as Record<string, unknown>;
			return c.json(
				await this.service.acting.run(
					who(c),
					"workflows.manage",
					{},
					{ name: c.req.param("name"), ...params },
					assertion,
				),
			);
		});
		api.get("/qr", (c) =>
			c.body(renderSVG(this.url, { border: 2 }), 200, {
				"Content-Type": "image/svg+xml; charset=utf-8",
			}),
		);
		api.get("/events", (c) => {
			this.service.authorize(who(c), "subscribe");
			const body = this.hub.open(
				who(c).login,
				c.req.header("last-event-id") ?? null,
			);
			return new Response(body, {
				headers: {
					"Content-Type": "text/event-stream; charset=utf-8",
					"X-Accel-Buffering": "no",
				},
			});
		});
		api.put("/subscriptions/:streamId", async (c) => {
			this.service.authorize(who(c), "subscribe");
			const sub = parse(SubscriptionBody, await jsonBody(c));
			const ok = this.hub.setSubscription(
				c.req.param("streamId"),
				who(c).login,
				sub,
				{ opened: true },
			);
			// A reconnect or deploy can retire the stream while this conditional PUT is in flight.
			if (!ok && c.req.query("ifOpen") !== "1")
				throw new RpcError("not_found", "no such stream; open /events again");
			return c.json({ ok });
		});
		app.route("/api/v1", api);
		app.all("/api/*", (c) =>
			c.json(
				{ error: { code: "not_found", message: "no such endpoint" } },
				404,
			),
		);

		app.get("*", (c) => this.staticFile(c));
	}

	private builtApp: { mtime: number; build: string | undefined } | null = null;

	/**
	 * The served app's build id (`<meta name="pulsar-build">`, written by
	 * web/scripts/finish-dist.ts): an open app that runs another build
	 * updates itself. Undefined when no built app is served.
	 */
	private async webBuild(): Promise<string | undefined> {
		const root = await this.webRoot;
		if (!root) return undefined;
		const file = join(root, "index.html");
		try {
			const mtime = (await stat(file)).mtimeMs;
			if (this.builtApp?.mtime !== mtime) {
				const html = await readFile(file, "utf8");
				const build = /<meta name="pulsar-build" content="([0-9a-f]+)">/.exec(
					html,
				)?.[1];
				this.builtApp = { mtime, build };
			}
			return this.builtApp.build;
		} catch {
			return undefined;
		}
	}

	private olderApps: { at: number; roots: Promise<string[]> } | null = null;

	/**
	 * The app folders of the older builds `pulsar setup` keeps next to this
	 * one (`<install root>/<version>/dist/web`, newest first), for pages that
	 * still run one of them (./static.ts). None when this app is not an
	 * installed build (a checkout, tests). Read again every 30 s.
	 */
	private olderWebRoots(root: string): Promise<string[]> {
		const now = Date.now();
		if (this.olderApps && now - this.olderApps.at < 30_000)
			return this.olderApps.roots;
		const roots = (async () => {
			try {
				const own = await realpath(root);
				const install = await realpath(installRoot());
				// own = <install>/<version>/dist/web
				const version = dirname(dirname(own));
				if (dirname(version) !== install) return [];
				const self = version.slice(install.length + 1);
				return (await retainedBuilds(install))
					.filter((v) => v !== self)
					.map((v) => join(install, v, "dist", "web"));
			} catch {
				return [];
			}
		})();
		this.olderApps = { at: now, roots };
		return roots;
	}

	/** The built app (see ./static.ts): precompressed, ETags, immutable `/_app/`. */
	private async staticFile(c: Context<Env>) {
		const root = await this.webRoot;
		if (!root) return c.text("the Pulsar app is not built on this node", 404);
		const path = c.req.path;
		const r = await serveStatic(
			root,
			path,
			{
				acceptEncoding: c.req.header("accept-encoding"),
				ifNoneMatch: c.req.header("if-none-match"),
			},
			path.startsWith("/_app/") ? await this.olderWebRoots(root) : [],
		);
		if (r.body === null) return c.body(null, 304, r.headers);
		return c.body(r.body, r.status as 200, r.headers);
	}
}
