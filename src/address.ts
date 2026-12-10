import { RpcError } from "./rpc.ts";
import { parseSelector, type Selector } from "./selector.ts";

/** Canonical address prefixes across the Pulsar bus. */
export const ADDRESS_KINDS = [
	"agent",
	"room",
	"operator",
	"select",
	"lane",
	"schedule",
] as const;

export type AddressKind = (typeof ADDRESS_KINDS)[number];

/** Reserved names that an agent cannot claim as its own slug/name. */
export const RESERVED_ADDRESS_NAMES = new Set<string>([
	"operator",
	"user",
	"human",
	"system",
	"agent",
	"room",
	"select",
	"lane",
	"schedule",
]);

/** Valid slug for `room:<slug>` and `lane:<slug>`. */
export const SLUG_RE = /^[a-z0-9][a-z0-9_-]{0,63}$/;

export type BusAddress =
	| { kind: "agent"; target: string }
	| { kind: "room"; slug: string }
	| { kind: "operator"; login?: string }
	| { kind: "select"; raw: string; selector: Selector }
	| { kind: "lane"; slug: string }
	| { kind: "schedule"; id: string };

export type WaitTarget =
	| { kind: "message" }
	| { kind: "idle"; target: string }
	| { kind: "reply"; messageId: string }
	| { kind: "room"; slug: string }
	| { kind: "lane"; slug: string; mode?: "any" | "ready" | "done" };

const ADDRESS_USAGE =
	"Use a prefixed address: agent:<name-or-id>, room:<slug>, operator, select:<terms>, lane:<slug>, or schedule:<id>.";

/**
 * Parses a strict canonical bus address (`<kind>:<target>`, or `operator`).
 * Splits only on the first `:` so colon-bearing agent ids like
 * `agent:studio/claude:abc123` parse cleanly.
 */
export function parseAddress(raw: string): BusAddress {
	const text = raw.trim();
	if (!text)
		throw new RpcError("bad_request", `Address is required. ${ADDRESS_USAGE}`);
	if (text === "operator") return { kind: "operator" };
	const colon = text.indexOf(":");
	if (colon <= 0)
		throw new RpcError(
			"bad_request",
			`Invalid address "${text}". ${ADDRESS_USAGE}`,
		);
	const kind = text.slice(0, colon).toLowerCase();
	const rest = text.slice(colon + 1).trim();
	switch (kind) {
		case "agent":
			if (!rest)
				throw new RpcError(
					"bad_request",
					`Invalid address "${text}": missing agent name or id after "agent:".`,
				);
			return { kind: "agent", target: rest };
		case "operator":
			if (!rest)
				throw new RpcError(
					"bad_request",
					'Invalid address "operator:": omit ":" for operator or pass operator:<login>.',
				);
			return { kind: "operator", login: rest };
		case "room":
			if (!SLUG_RE.test(rest))
				throw new RpcError(
					"bad_request",
					`Invalid room address "${text}": use lowercase letters, digits, hyphens, or underscores after "room:".`,
				);
			return { kind: "room", slug: rest };
		case "lane":
			if (!SLUG_RE.test(rest))
				throw new RpcError(
					"bad_request",
					`Invalid lane address "${text}": use lowercase letters, digits, hyphens, or underscores after "lane:".`,
				);
			return { kind: "lane", slug: rest };
		case "schedule":
			if (!rest)
				throw new RpcError(
					"bad_request",
					`Invalid schedule address "${text}": missing schedule id after "schedule:".`,
				);
			return { kind: "schedule", id: rest };
		case "select":
			if (!rest)
				throw new RpcError(
					"bad_request",
					`Invalid selector address "${text}": pass terms or "*" after "select:", e.g. select:* or select:project=pulsar.`,
				);
			return { kind: "select", raw: rest, selector: parseSelector(rest) };
		default:
			throw new RpcError(
				"bad_request",
				`Unknown address prefix "${kind}:" in "${text}". ${ADDRESS_USAGE}`,
			);
	}
}

/**
 * Parses a `wait` target:
 * - `"message"` (default)
 * - `"idle:agent:<name-or-id>"`
 * - `"reply:<message_id>"`
 * - `"room:<slug>"` / `"lane:<slug>"` / `"lane:<slug>:ready"` / `"lane:<slug>:done"`
 */
export function parseWaitTarget(raw: string): WaitTarget {
	const text = raw.trim() || "message";
	if (text === "message") return { kind: "message" };
	if (text.startsWith("reply:")) {
		const messageId = text.slice(6).trim();
		if (!messageId)
			throw new RpcError(
				"bad_request",
				'Invalid wait target "reply:": pass reply:<message_id>.',
			);
		return { kind: "reply", messageId };
	}
	if (text.startsWith("idle:")) {
		const inner = text.slice(5).trim();
		if (!inner.startsWith("agent:"))
			throw new RpcError(
				"bad_request",
				`Invalid wait target "${text}". Use idle:agent:<name-or-id>.`,
			);
		const addr = parseAddress(inner);
		if (addr.kind !== "agent")
			throw new RpcError(
				"bad_request",
				`Invalid wait target "${text}". Use idle:agent:<name-or-id>.`,
			);
		return { kind: "idle", target: addr.target };
	}
	if (text.startsWith("room:")) {
		const addr = parseAddress(text);
		if (addr.kind === "room") return { kind: "room", slug: addr.slug };
	}
	if (text.startsWith("lane:")) {
		const rest = text.slice(5).trim();
		const sep = rest.indexOf(":");
		if (sep > 0) {
			const slug = rest.slice(0, sep).trim();
			const suffix = rest.slice(sep + 1).trim();
			if (SLUG_RE.test(slug) && (suffix === "ready" || suffix === "done")) {
				return { kind: "lane", slug, mode: suffix };
			}
			throw new RpcError(
				"bad_request",
				`Invalid lane wait target "${text}". Use lane:<slug>, lane:<slug>:ready, or lane:<slug>:done.`,
			);
		}
		const addr = parseAddress(text);
		if (addr.kind === "lane") return { kind: "lane", slug: addr.slug };
	}
	throw new RpcError(
		"bad_request",
		`Invalid wait target "${text}". Use "message", "idle:agent:<name-or-id>", "reply:<message_id>", "room:<slug>", "lane:<slug>", "lane:<slug>:ready", or "lane:<slug>:done".`,
	);
}

/** Canonical `agent:<id-or-name>` address. */
export function agentAddr(idOrName: string): string {
	return idOrName.startsWith("agent:") ? idOrName : `agent:${idOrName}`;
}

/** Canonical `room:<slug>` address. */
export function roomAddr(slug: string): string {
	return slug.startsWith("room:") ? slug : `room:${slug}`;
}

/** Canonical `operator` or `operator:<login>` address. */
export function operatorAddr(login?: string): string {
	return login ? `operator:${login}` : "operator";
}

/** Canonical `select:<terms>` address. */
export function selectAddr(terms: string): string {
	return terms.startsWith("select:") ? terms : `select:${terms}`;
}

/** Canonical `lane:<slug>` address. */
export function laneAddr(slug: string): string {
	return slug.startsWith("lane:") ? slug : `lane:${slug}`;
}

/** Canonical `schedule:<id>` address. */
export function scheduleAddr(id: string): string {
	return id.startsWith("schedule:") ? id : `schedule:${id}`;
}

/** Strips a leading `agent:` prefix when displaying or looking up an internal id. */
export function stripAgentPrefix(raw: string): string {
	return raw.startsWith("agent:") ? raw.slice(6) : raw;
}

/** Formats any parsed `BusAddress` back into its canonical string form. */
export function formatAddress(addr: BusAddress): string {
	switch (addr.kind) {
		case "agent":
			return agentAddr(addr.target);
		case "room":
			return roomAddr(addr.slug);
		case "operator":
			return operatorAddr(addr.login);
		case "select":
			return selectAddr(addr.raw);
		case "lane":
			return laneAddr(addr.slug);
		case "schedule":
			return scheduleAddr(addr.id);
	}
}
