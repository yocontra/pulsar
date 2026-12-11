import type { IncomingMessage, ServerResponse } from "node:http";
import type { Context, Hono } from "hono";
import { z } from "zod";
import type { EventHub } from "../http/events.ts";
import type { Identity } from "../http/identity.ts";
import { TURN_NOTIFY_MODES, type UserSessionInfo } from "../http/wire.ts";
import { fail } from "../rpc.ts";
import { ACTING_OPS } from "../service/authorize.ts";
import type { Principal } from "../service/caller.ts";
import type { PulsarService, RelyingParty } from "../service/index.ts";
import { LIMITS } from "../service/limits.ts";
import { FACET_KEYS } from "../service/views.ts";
import { RECEIPT_STATES } from "../types.ts";
import { MAX_UPLOAD_IMAGES, UPLOAD_IMAGE_ID } from "../upload-images.ts";

export interface FedHandler {
	handle(req: Request, who: Identity | null): Promise<Response>;
}

export type UserPrincipal = Extract<Principal, { kind: "human" }> & {
	nodeId: string;
};

export type Env = {
	Bindings: { incoming: IncomingMessage; outgoing: ServerResponse };
	Variables: {
		principal: UserPrincipal;
		teamApp: boolean;
		teamIdentity: boolean;
		session: UserSessionInfo | null;
		cacheControl?: string;
	};
};

export const who = (c: Context<Env>) => c.get("principal");

export interface HttpRouteContext {
	api: Hono<Env>;
	service: PulsarService;
	hub: EventHub;
	relyingParty: () => RelyingParty;
	sessionDevice: (me: UserPrincipal) => {
		node: string;
		nodeId: string;
		pulsarNode: boolean;
	};
	auditSessionStart: (
		me: UserPrincipal,
		session: UserSessionInfo,
		label: string,
	) => void;
	resolveAgentId: (id: string) => string;
}

// img-src: the app shows transcript images as blob: URLs it fetched with X-Pulsar.
// frame-src: a transcript PDF opens in an in-app frame from such a blob: URL
// (the app checks the bytes are application/pdf first); nothing else frames.
// frame-ancestors 'self': WebKit applies this CSP to that blob: document too,
// so 'none' would refuse it; other origins still can't frame the app.
export const CSP =
	"default-src 'self'; script-src 'self'; img-src 'self' data: blob:; frame-src 'self' blob:; frame-ancestors 'self'; base-uri 'none'; form-action 'none'; object-src 'none'";

export const STATUS: Record<string, number> = {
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

export const optionalText = (max: number) => z.string().max(max).optional();
export const limit = (dflt: number, max: number) =>
	z.coerce.number().int().min(1).max(max).default(dflt);
export const strictObj = <S extends z.ZodRawShape>(shape: S) =>
	z.object(shape).strict();
export const actingObj = <S extends z.ZodRawShape>(shape: S) =>
	strictObj({ ...shape, assertion: z.unknown().optional() });
export const TreeSort = z.enum(["needs", "busy", "recent", "name"]);
export const AgentSort = z.enum(["attention", "recent", "name", "busy"]);

export const Q = {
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

export const PriceNumber = z.number().min(0).max(10_000);
export const UsagePriceBody = strictObj({
	model: z.string().min(1).max(200),
	/** Dollars per million tokens; null drops the edit (back to the default). */
	price: strictObj({
		input: PriceNumber,
		output: PriceNumber,
		cacheRead: PriceNumber,
		cacheWrite5m: PriceNumber,
		cacheWrite1h: PriceNumber,
	}).nullable(),
});

export const LimitSettingsBody = strictObj({
	enabled: z.boolean().optional(),
	/** 1 to 3 whole percents from 1 to 99. */
	thresholds: z.array(z.number().int().min(1).max(99)).min(1).max(3).optional(),
});

/** How long `GET /usage?refresh=1` waits for the scan before answering anyway. */
export const USAGE_REFRESH_WAIT_MS = 8000;

export const SendBody = strictObj({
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
});

export const SessionOptionsBody = strictObj({
	device: z.string().max(200).optional(),
});

export const SessionVerifyBody = strictObj({
	requestId: z.string().max(200),
	assertion: z.unknown(),
});

export const SubscriptionBody = strictObj({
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
});

/** `POST /agents/:id/attachments`: the manifest (checked by the handler) and, on another machine, the assertion. */
export const AttachmentsBody = actingObj({ manifest: z.unknown() });
/** `POST /api/v1/client-errors`: may come as a beacon, without X-Pulsar. */
export const CLIENT_ERRORS = "/api/v1/client-errors";
/** `PUT /api/v1/agents/:id/attachments/:upload/:index`: exempt from the 2 MB JSON limit. */
export const ATTACHMENT_PUT =
	/^\/api\/v1\/agents\/.+\/attachments\/[^/]+\/\d+$/;
export const Decision = z.enum([
	"allow-once",
	"allow-session",
	"deny",
	"answer",
]);
export const AssertionOnlyBody = actingObj({});
/** `POST /acting/options`: the home node's challenge for one acting op (src/service/acting.ts). */
export const ActingOptionsBody = strictObj({
	op: z.enum(ACTING_OPS),
	agent: z.string().max(600).optional(),
	machine: z.string().max(200).optional(),
	params: z.unknown().optional(),
});
/** `POST /agents/launch`: params go to the handler as sent (the challenge signs them). */
export const LaunchBody = actingObj({
	machine: z.string().max(200).optional(),
	params: z.unknown(),
});
export const LaunchRefsQuery = z.object({ cwd: z.string().min(1).max(4096) });
export const ProfileBody = strictObj({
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
});
export const ControlPolicyBody = strictObj({
	policy: z.enum(["confirm", "auto-owned", "deny"]),
});
export const ScriptRunBody = actingObj({
	scriptId: z.string().min(1).max(200),
});
export const ForkBody = actingObj({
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
});
export const CheckpointCreateBody = actingObj({
	label: z.string().max(240).optional(),
	turnId: z.string().max(200).optional(),
	eventId: z.string().max(200).optional(),
});
export const TerminalOpenBody = actingObj({
	mode: z.enum(["attach", "shell"]).optional(),
	cols: z.number().int().min(20).max(400).optional(),
	rows: z.number().int().min(5).max(150).optional(),
});
export const TerminalInputBody = strictObj({
	data: z.string().min(1).max(16384),
});
export const TerminalResizeBody = strictObj({
	cols: z.number().int().min(20).max(400),
	rows: z.number().int().min(5).max(150),
});
export const RoomCreateBody = strictObj({
	slug: z.string().trim().min(1).max(64),
	title: z.string().trim().max(200).optional(),
	goal: z.string().max(4000).nullable().optional(),
	kind: z.enum(["room", "swarm", "committee"]).optional(),
	members: z.array(z.string().max(200)).max(64).optional(),
});
export const RoomMessageBody = strictObj({
	body: z.string().min(1).max(32000),
	title: z.string().trim().max(200).optional(),
	goal: z.string().max(4000).nullable().optional(),
	kind: z.enum(["room", "swarm", "committee"]).optional(),
	members: z.array(z.string().max(200)).max(64).optional(),
	priority: z.enum(["urgent", "normal", "fyi"]).optional(),
	pinned: z.boolean().optional(),
	replyTo: z.string().max(120).nullable().optional(),
});
export const RoomMemberBody = strictObj({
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
});
export const RoomPinBody = strictObj({ pinned: z.boolean().default(true) });
export const RoomArchiveBody = strictObj({
	archived: z.boolean().default(true),
});
export const CommitteeBody = strictObj({
	topic: z.string().trim().min(1).max(4000),
	slug: z.string().trim().max(64).optional(),
	title: z.string().trim().max(200).optional(),
	agentIds: z.array(z.string().max(200)).max(16).optional(),
});
export const AdvisorBody = strictObj({
	question: z.string().trim().min(1).max(4000),
	targetAgentId: z.string().max(200).optional(),
	advisorId: z.string().max(200).optional(),
	slug: z.string().trim().max(64).optional(),
	title: z.string().trim().max(200).optional(),
});
export const LaneTaskInputSchema = z.object({
	id: z.string().max(64).optional(),
	title: z.string().trim().min(1).max(240),
	description: z.string().max(8000).nullable().optional(),
	priority: z.number().int().min(-100).max(100).optional(),
	deps: z.array(z.string().max(64)).max(32).optional(),
	files: z.array(z.string().max(500)).max(64).optional(),
	maxAttempts: z.number().int().min(1).max(20).optional(),
});
export const LaneCreateBody = actingObj({
	action: z.literal("create").optional(),
	slug: z.string().trim().min(1).max(64),
	title: z.string().trim().min(1).max(200),
	goal: z.string().max(2000).nullable().optional(),
	roomSlug: z.string().trim().max(64).nullable().optional(),
	tasks: z.array(LaneTaskInputSchema).max(200).optional(),
});
export const LaneTasksBody = actingObj({
	action: z.literal("add_tasks").optional(),
	slug: z.string().trim().min(1).max(64).optional(),
	tasks: z.array(LaneTaskInputSchema).min(1).max(200),
});
export const ScheduleCreateBody = actingObj({
	action: z.literal("create").optional(),
	name: z.string().trim().min(1).max(120),
	kind: z.enum(["cron", "heartbeat"]),
	expr: z.string().max(120).nullable().optional(),
	intervalSec: z.number().int().min(10).max(86_400).optional(),
	target: z.string().trim().min(1).max(200),
	prompt: z.string().max(8000).default(""),
	skipIfBusy: z.boolean().optional(),
});
export const ScheduleUpdateBody = actingObj({
	name: z.string().trim().min(1).max(120).optional(),
	expr: z.string().max(120).nullable().optional(),
	intervalSec: z.number().int().min(10).max(86_400).optional(),
	target: z.string().trim().min(1).max(200).optional(),
	prompt: z.string().max(8000).optional(),
	skipIfBusy: z.boolean().optional(),
});
export const WhyQuery = z.object({
	sha: z.string().min(4).max(64),
	repoRoot: optionalText(4096),
});
// The answer is checked against its prompt by the approvals service.
export const Answer = z.record(z.string(), z.unknown()).optional();
export const ApprovalOptionsBody = strictObj({
	decision: Decision,
	note: z.string().max(2000).optional(),
	answer: Answer,
});
// A passkey assertion, or (a prompt on this machine) the request's passkey
// session plus the input hash and rules the card showed.
export const DecideBody = ApprovalOptionsBody.extend({
	assertion: z.record(z.string(), z.unknown()).optional(),
	inputHash: z.string().max(128).optional(),
	sessionRules: z.array(z.string().max(4000)).max(200).nullable().optional(),
});
export const RegisterOptionsBody = strictObj({
	label: z.string().max(80).default("browser"),
});
export const RegisterVerifyBody = strictObj({
	response: z.record(z.string(), z.unknown()),
});

export const PushSubscribeBody = z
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
export const PushUnsubscribeBody = strictObj({
	endpoint: z.string().max(2000),
});
export const PushSettingsBody = strictObj({
	endpoint: z.string().max(2000),
	turns: z.enum(TURN_NOTIFY_MODES).optional(),
	inApp: z.boolean().optional(),
	previews: z.boolean().optional(),
	commandApprovals: z.boolean().optional(),
});

export function parse<T extends z.ZodType>(
	schema: T,
	value: unknown,
): z.infer<T> {
	const r = schema.safeParse(value);
	if (!r.success)
		fail(
			"bad_request",
			r.error.issues
				.map((i) => `${i.path.join(".") || "request"}: ${i.message}`)
				.join("; "),
		);
	return r.data;
}

/** Routes that change what the user is told or who is signed in need a passkey session. */
export function requireSession(c: Context<Env>) {
	if (!c.get("session"))
		fail(
			"session_required",
			"prove you're human first (Prove Human, Face ID / Touch ID)",
		);
}

export async function jsonBody(c: Context<Env>): Promise<unknown> {
	try {
		return await c.req.json();
	} catch {
		fail("bad_request", "the body must be JSON");
	}
}

export async function optionalJsonBody(c: Context<Env>): Promise<unknown> {
	const text = await c.req.text();
	if (!text.trim()) return {};
	try {
		return JSON.parse(text);
	} catch {
		fail("bad_request", "the body must be JSON");
	}
}

export async function jsonObject(
	c: Context<Env>,
	optional = false,
): Promise<Record<string, unknown>> {
	const raw = await (optional ? optionalJsonBody(c) : jsonBody(c));
	if (!raw || typeof raw !== "object" || Array.isArray(raw))
		fail("bad_request", "the body must be an object");
	return raw as Record<string, unknown>;
}

export function inlineImageResponse(
	c: Context<Env>,
	image: { data: Buffer | Uint8Array; mediaType: string },
	cacheControl?: string,
) {
	if (cacheControl) c.set("cacheControl", cacheControl);
	return c.body(new Uint8Array(image.data), 200, {
		"Content-Type": image.mediaType,
		"Content-Disposition": "inline",
		"X-Content-Type-Options": "nosniff",
		"Content-Security-Policy": "sandbox; default-src 'none'",
	});
}

export function actingPost(
	ctx: HttpRouteContext,
	path: string,
	op: (typeof ACTING_OPS)[number],
	opts: {
		optional?: boolean;
		method?: "post" | "patch" | "put" | "delete";
		target?: (c: Context<Env>) => { agent?: string; machine?: string };
		check?: (params: Record<string, unknown>) => unknown;
		params?: (
			c: Context<Env>,
			raw: Record<string, unknown>,
		) => Record<string, unknown>;
	} = {},
) {
	const handler = async (c: Context<Env>) => {
		const { assertion, ...rest } = await jsonObject(c, opts.optional);
		const params = opts.params ? opts.params(c, rest) : rest;
		opts.check?.(params);
		return c.json(
			await ctx.service.acting.run(
				who(c),
				op,
				opts.target ? opts.target(c) : {},
				params,
				assertion,
			),
		);
	};
	ctx.api[opts.method ?? "post"](path, handler);
}

export function actingSchemaPost<T extends z.ZodType>(
	ctx: HttpRouteContext,
	path: string,
	op: (typeof ACTING_OPS)[number],
	schema: T,
	opts: {
		optional?: boolean;
		method?: "post" | "patch" | "put" | "delete";
		target?: (c: Context<Env>) => { agent?: string; machine?: string };
		params?: (
			c: Context<Env>,
			parsed: Omit<z.infer<T>, "assertion">,
		) => Record<string, unknown>;
	} = {},
) {
	ctx.api[opts.method ?? "post"](path, async (c) => {
		const raw = await (opts.optional ? optionalJsonBody(c) : jsonBody(c));
		const { assertion, ...rest } = parse(schema, raw) as {
			assertion?: unknown;
		} & Record<string, unknown>;
		return c.json(
			await ctx.service.acting.run(
				who(c),
				op,
				opts.target ? opts.target(c) : {},
				opts.params
					? opts.params(c, rest as Omit<z.infer<T>, "assertion">)
					: rest,
				assertion,
			),
		);
	});
}

export function authedGet(
	ctx: HttpRouteContext,
	path: string,
	op: typeof import("../service/authorize.ts").OPS[number],
	fn: (c: Context<Env>, id: string) => Promise<unknown> | unknown,
) {
	ctx.api.get(path, async (c) => {
		const id = c.req.param("id") ?? "";
		ctx.service.authorize(who(c), op, id || undefined);
		return c.json(await fn(c, id));
	});
}

export function decodeParam(raw: string): string {
	try {
		return raw.includes("%") ? decodeURIComponent(raw) : raw;
	} catch {
		fail("bad_request", "invalid URI encoding");
	}
}
