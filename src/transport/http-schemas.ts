import type { IncomingMessage, ServerResponse } from "node:http";
import type { Context, Hono } from "hono";
import { z } from "zod";
import { ACTING_OPS } from "../http/wire/acting.ts";
import { TURN_NOTIFY_MODES, type UserSessionInfo } from "../http/wire.ts";
import type { Identity } from "../net/identity.ts";
import { PUSH_CATEGORIES, validZone } from "../push/policy.ts";
import { fail } from "../rpc.ts";
import type { Principal } from "../service/caller.ts";
import type { PulsarService, RelyingParty } from "../service/index.ts";
import { LIMITS } from "../service/limits.ts";
import { FACET_KEYS } from "../service/views.ts";
import { RECEIPT_STATES } from "../types.ts";
import { MAX_UPLOAD_IMAGES, UPLOAD_IMAGE_ID } from "../upload-images.ts";
import type { EventHub } from "./events.ts";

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
		csp?: string;
		frameOptions?: "DENY" | "SAMEORIGIN";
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
	failed_precondition: 409,
	no_passkey: 409,
	not_a_terminal: 403,
	bad_assertion: 403,
	too_large: 413,
	unsupported_media: 415,
	rate_limited: 429,
	session_required: 401,
	unsupported: 409,
	not_implemented: 501,
	unavailable: 503,
	unreachable: 503,
	upgrade: 426,
	git_failed: 409,
	git_refused: 409,
	confirm_busy: 409,
	confirm_default: 409,
};

const s = (max: number, min?: number) =>
	(min ? z.string().min(min) : z.string()).max(max);
const ts = (max: number, min?: number) =>
	(min ? z.string().trim().min(min) : z.string().trim()).max(max);
const int = (min: number, max: number) => z.number().int().min(min).max(max);
const bool = z.boolean();
const ROOM_KIND = z.enum(["room", "swarm", "committee"]);

export const optionalText = (max: number) => s(max).optional();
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
		q: s(200).default(""),
		scope: z.enum(["all", "local", "peers"]).default("all"),
	}),
	search: z.object({ q: s(200).default("") }),
	searchMessages: z.object({
		q: s(200).default(""),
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
		path: s(4096, 1),
	}),
	files: z.object({ q: s(200).default("") }),
	fileTree: z.object({ path: s(4096).default("") }),
	fileContent: z.object({
		path: s(4096, 1),
		raw: z.enum(["1"]).optional(),
		download: z.enum(["1"]).optional(),
		reveal: z.enum(["1"]).optional(),
	}),
	receipts: z.object({
		state: z.enum(RECEIPT_STATES).optional(),
		cursor: optionalText(100),
		limit: limit(100, 500),
	}),
	usage: z.object({
		period: z.enum(["24h", "7d", "30d", "90d"]).default("7d"),
		tz: z.coerce.number().int().min(-1440).max(1440).default(0),
		refresh: z.enum(["0", "1"]).optional(),
	}),
	diagnostics: z.object({ refresh: z.enum(["0", "1"]).optional() }),
};

export const PriceNumber = z.number().min(0).max(10_000);
export const UsagePriceBody = strictObj({
	model: s(200, 1),
	price: strictObj({
		input: PriceNumber,
		output: PriceNumber,
		cacheRead: PriceNumber,
		cacheWrite5m: PriceNumber,
		cacheWrite1h: PriceNumber,
	}).nullable(),
});

export const LimitSettingsBody = strictObj({
	enabled: bool.optional(),
	thresholds: z.array(int(1, 99)).min(1).max(3).optional(),
});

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
	to: optionalText(4000),
	ids: z.array(s(300, 1)).max(LIMITS.maxSendIds).optional(),
	body: optionalText(LIMITS.maxBody * 2),
	priority: z.enum(["urgent", "normal", "fyi"]).default("normal"),
	expectReply: bool.default(false),
	dryRun: bool.default(false),
	resolveToken: optionalText(100),
	viaParent: bool.optional(),
	clientId: z
		.string()
		.regex(/^[A-Za-z0-9_.:-]{8,100}$/)
		.optional(),
});

export const SessionOptionsBody = strictObj({ device: optionalText(200) });

export const SessionVerifyBody = strictObj({
	requestId: s(200),
	assertion: z.unknown(),
});

export const SubscriptionBody = strictObj({
	expanded: z.array(s(1000)).max(500).default([]),
	window: z
		.object({
			group: z.enum(["machines", "projects"]),
			filter: optionalText(2000),
			sort: TreeSort.optional(),
		})
		.nullable()
		.default(null),
	session: s(300).nullable().default(null),
	subagents: z.array(s(300)).max(50).default([]),
	query: s(4000).nullable().default(null),
	results: z
		.object({
			selector: s(4000),
			sort: AgentSort.optional(),
			offset: int(0, 100_000).optional(),
			limit: int(1, 500).optional(),
		})
		.nullable()
		.default(null),
	receipts: z.array(s(100)).max(50).default([]),
	queue: z.array(s(300)).max(10).default([]),
	git: z.array(s(300)).max(20).default([]),
	changes: z
		.object({ agent: s(300), mode: z.enum(["worktree", "base"]) })
		.nullable()
		.default(null),
});

export const AttachmentsBody = actingObj({ manifest: z.unknown() });
export const CLIENT_ERRORS = "/api/v1/client-errors";
export const ATTACHMENT_PUT =
	/^\/api\/v1\/agents\/.+\/attachments\/[^/]+\/\d+$/;
export const Decision = z.enum([
	"allow-once",
	"allow-session",
	"deny",
	"answer",
]);
export const AssertionOnlyBody = actingObj({});
export const ActingOptionsBody = strictObj({
	op: z.enum(ACTING_OPS),
	agent: optionalText(600),
	machine: optionalText(200),
	params: z.unknown().optional(),
});
export const LaunchBody = actingObj({
	machine: optionalText(200),
	params: z.unknown(),
});
export const LaunchRefsQuery = z.object({ cwd: s(4096, 1) });
export const ProfileBody = strictObj({
	id: optionalText(128),
	name: ts(128, 1),
	harness: s(64).nullable().optional(),
	model: s(200).nullable().optional(),
	effort: s(64).nullable().optional(),
	mode: s(64).nullable().optional(),
	worktree: bool.optional(),
	copyEnv: bool.optional(),
	tags: z.array(s(64)).max(32).optional(),
	promptPrefix: s(4000).nullable().optional(),
	setupCmd: s(1000).nullable().optional(),
});
export const ControlPolicyBody = strictObj({
	policy: z.enum(["confirm", "auto-owned", "deny"]),
});
export const ScriptRunBody = actingObj({ scriptId: s(200, 1) });
export const ForkBody = actingObj({
	worktree: bool.optional(),
	copyEnv: bool.optional(),
	branch: optionalText(250),
	base: optionalText(250),
	harness: optionalText(64),
	model: optionalText(200),
	effort: optionalText(64),
	profile: optionalText(128),
	prompt: optionalText(16000),
	name: optionalText(80),
	ref: optionalText(200),
});
export const CheckpointCreateBody = actingObj({
	label: optionalText(240),
	turnId: optionalText(200),
	eventId: optionalText(200),
});
export const TerminalOpenBody = actingObj({
	expectedPid: int(2, 2147483647).optional(),
	mode: z.enum(["attach", "shell"]).optional(),
	cols: int(20, 400).optional(),
	rows: int(5, 150).optional(),
});
export const TerminalInputBody = strictObj({ data: s(16384, 1) });
export const TerminalResizeBody = strictObj({
	cols: int(20, 400),
	rows: int(5, 150),
});
export const RoomCreateBody = strictObj({
	createOnly: z.boolean().optional(),
	slug: ts(64, 1),
	title: ts(200).optional(),
	goal: s(4000).nullable().optional(),
	kind: ROOM_KIND.optional(),
	members: z.array(s(200)).max(64).optional(),
});
export const RoomMessageBody = strictObj({
	body: s(32000, 1),
	title: ts(200).optional(),
	goal: s(4000).nullable().optional(),
	kind: ROOM_KIND.optional(),
	members: z.array(s(200)).max(64).optional(),
	priority: z.enum(["urgent", "normal", "fyi"]).optional(),
	pinned: bool.optional(),
	replyTo: s(120).nullable().optional(),
});
export const RoomMemberBody = strictObj({
	member: ts(200, 1),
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
export const RoomPinBody = strictObj({ pinned: bool.default(true) });
export const RoomArchiveBody = strictObj({ archived: bool.default(true) });
export const CommitteeBody = strictObj({
	topic: ts(4000, 1),
	slug: ts(64).optional(),
	title: ts(200).optional(),
	agentIds: z.array(s(200)).max(16).optional(),
});
export const AdvisorBody = strictObj({
	question: ts(4000, 1),
	targetAgentId: optionalText(200),
	advisorId: optionalText(200),
	slug: ts(64).optional(),
	title: ts(200).optional(),
});
export const LaneTaskInputSchema = z.object({
	id: optionalText(64),
	title: ts(240, 1),
	description: s(8000).nullable().optional(),
	priority: int(-100, 100).optional(),
	deps: z.array(s(64)).max(32).optional(),
	files: z.array(s(500)).max(64).optional(),
	maxAttempts: int(1, 20).optional(),
});
export const LaneCreateBody = actingObj({
	action: z.literal("create").optional(),
	slug: ts(64, 1),
	title: ts(200, 1),
	goal: s(2000).nullable().optional(),
	roomSlug: z.string().trim().max(64).nullable().optional(),
	tasks: z.array(LaneTaskInputSchema).max(200).optional(),
});
export const LaneTasksBody = actingObj({
	action: z.literal("add_tasks").optional(),
	slug: ts(64, 1).optional(),
	tasks: z.array(LaneTaskInputSchema).min(1).max(200),
});
export const ScheduleCreateBody = actingObj({
	action: z.literal("create").optional(),
	name: ts(120, 1),
	kind: z.enum(["cron", "heartbeat"]),
	expr: s(120).nullable().optional(),
	intervalSec: int(10, 86_400).optional(),
	target: ts(200, 1),
	prompt: s(8000).default(""),
	skipIfBusy: bool.optional(),
});
export const ScheduleUpdateBody = actingObj({
	name: ts(120, 1).optional(),
	expr: s(120).nullable().optional(),
	intervalSec: int(10, 86_400).optional(),
	target: ts(200, 1).optional(),
	prompt: optionalText(8000),
	skipIfBusy: bool.optional(),
});
export const WhyQuery = z.object({
	sha: s(64, 4),
	repoRoot: optionalText(4096),
});
export const Answer = z.record(z.string(), z.unknown()).optional();
export const ApprovalOptionsBody = strictObj({
	decision: Decision,
	note: optionalText(2000),
	answer: Answer,
});
export const DecideBody = ApprovalOptionsBody.extend({
	assertion: z.record(z.string(), z.unknown()).optional(),
	inputHash: optionalText(128),
	sessionRules: z.array(s(4000)).max(200).nullable().optional(),
});
export const RegisterOptionsBody = strictObj({
	label: s(80).default("browser"),
});
export const RegisterVerifyBody = strictObj({
	response: z.record(z.string(), z.unknown()),
});

const pushZone = z.string().min(1).max(100).refine(validZone);
const pushTime = z.string().regex(/^([01]\d|2[0-3]):[0-5]\d$/);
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
		timeZone: pushZone.optional(),
	})
	.strip();
export const PushUnsubscribeBody = strictObj({ endpoint: s(2000) });
export const PushSettingsBody = strictObj({
	deviceZone: pushZone.optional(),
	policy: strictObj({
		categories: z.partialRecord(z.enum(PUSH_CATEGORIES), bool).optional(),
		minutes: z
			.union([
				z.literal(1),
				z.literal(3),
				z.literal(5),
				z.literal(15),
				z.literal(30),
			])
			.optional(),
		days: z
			.array(z.number().int().min(0).max(6))
			.min(1)
			.max(7)
			.refine((days) => new Set(days).size === days.length)
			.optional(),
		quiet: bool.optional(),
		start: pushTime.optional(),
		end: pushTime.optional(),
		timeZone: pushZone.optional(),
		followDevice: bool.optional(),
	}).optional(),
	endpoint: s(2000),
	turns: z.enum(TURN_NOTIFY_MODES).optional(),
	inApp: bool.optional(),
	previews: bool.optional(),
	commandApprovals: bool.optional(),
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

/** The path, the operation and the parameter of each session control. */
export const CONTROL_ROUTES = [
	["mode", "agents.mode", "mode"],
	["command", "agents.command", "line"],
	["controls/plan", "agents.plan", "planId"],
] as const;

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
