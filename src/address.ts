import { fail } from "./rpc.ts";
import { parseSelector, type Selector } from "./selector.ts";
import type { Agent } from "./types.ts";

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

function badAddress(message: string): never {
	fail("bad_request", message);
}

export function parseAddress(raw: string): BusAddress {
	const text = raw.trim();
	if (!text) badAddress(`Address is required. ${ADDRESS_USAGE}`);
	if (text === "operator") return { kind: "operator" };
	const colon = text.indexOf(":");
	if (colon <= 0) badAddress(`Invalid address "${text}". ${ADDRESS_USAGE}`);
	const kind = text.slice(0, colon).toLowerCase();
	const rest = text.slice(colon + 1).trim();
	switch (kind) {
		case "agent":
			if (!rest)
				badAddress(
					`Invalid address "${text}": missing agent name or id after "agent:".`,
				);
			return { kind: "agent", target: rest };
		case "operator":
			if (!rest)
				badAddress(
					'Invalid address "operator:": omit ":" for operator or pass operator:<login>.',
				);
			return { kind: "operator", login: rest };
		case "room":
			if (!SLUG_RE.test(rest))
				badAddress(
					`Invalid room address "${text}": use lowercase letters, digits, hyphens, or underscores after "room:".`,
				);
			return { kind: "room", slug: rest };
		case "lane":
			if (!SLUG_RE.test(rest))
				badAddress(
					`Invalid lane address "${text}": use lowercase letters, digits, hyphens, or underscores after "lane:".`,
				);
			return { kind: "lane", slug: rest };
		case "schedule":
			if (!rest)
				badAddress(
					`Invalid schedule address "${text}": missing schedule id after "schedule:".`,
				);
			return { kind: "schedule", id: rest };
		case "select":
			if (!rest)
				badAddress(
					`Invalid selector address "${text}": pass terms or "*" after "select:", e.g. select:* or select:project=pulsar.`,
				);
			return { kind: "select", raw: rest, selector: parseSelector(rest) };
		default:
			badAddress(
				`Unknown address prefix "${kind}:" in "${text}". ${ADDRESS_USAGE}`,
			);
	}
}

export function parseWaitTarget(raw: string): WaitTarget {
	const text = raw.trim() || "message";
	if (text === "message") return { kind: "message" };
	if (text.startsWith("reply:")) {
		const messageId = text.slice(6).trim();
		if (!messageId)
			badAddress('Invalid wait target "reply:": pass reply:<message_id>.');
		return { kind: "reply", messageId };
	}
	if (text.startsWith("idle:")) {
		const inner = text.slice(5).trim();
		if (!inner.startsWith("agent:"))
			badAddress(`Invalid wait target "${text}". Use idle:agent:<name-or-id>.`);
		const addr = parseAddress(inner);
		if (addr.kind !== "agent")
			badAddress(`Invalid wait target "${text}". Use idle:agent:<name-or-id>.`);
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
			badAddress(
				`Invalid lane wait target "${text}". Use lane:<slug>, lane:<slug>:ready, or lane:<slug>:done.`,
			);
		}
		const addr = parseAddress(text);
		if (addr.kind === "lane") return { kind: "lane", slug: addr.slug };
	}
	badAddress(
		`Invalid wait target "${text}". Use "message", "idle:agent:<name-or-id>", "reply:<message_id>", "room:<slug>", "lane:<slug>", "lane:<slug>:ready", or "lane:<slug>:done".`,
	);
}

export function agentAddr(idOrName: string): string {
	return idOrName.startsWith("agent:") ? idOrName : `agent:${idOrName}`;
}

export function roomAddr(slug: string): string {
	return slug.startsWith("room:") ? slug : `room:${slug}`;
}

export function operatorAddr(login?: string): string {
	return login ? `operator:${login}` : "operator";
}

export function selectAddr(terms: string): string {
	return terms.startsWith("select:") ? terms : `select:${terms}`;
}

export function laneAddr(slug: string): string {
	return slug.startsWith("lane:") ? slug : `lane:${slug}`;
}

export function scheduleAddr(id: string): string {
	return id.startsWith("schedule:") ? id : `schedule:${id}`;
}

export function stripAgentPrefix(raw: string): string {
	return raw.startsWith("agent:") ? raw.slice(6) : raw;
}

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

export function isAddress(id: string): boolean {
	return id.includes("/") && !isLocalSubagentId(id);
}

export const SUB_MARK = "/sub:";

export function splitSubagentId(
	id: string,
): { parentId: string; key: string } | null {
	const at = id.lastIndexOf(SUB_MARK);
	if (at <= 0) return null;
	const key = id.slice(at + SUB_MARK.length);
	if (!key || key.includes("/")) return null;
	return { parentId: id.slice(0, at), key };
}

export function isLocalSubagentId(id: string): boolean {
	const parts = splitSubagentId(id);
	return Boolean(
		parts && !parts.parentId.includes("/") && parts.parentId.includes(":"),
	);
}

export function isRemote(agent: Agent): boolean {
	return Boolean(agent.meta.machineId) && isAddress(agent.id);
}

export function splitAddress(
	id: string,
): { machineId: string; localId: string } | null {
	if (isLocalSubagentId(id)) return null;
	const slash = id.indexOf("/");
	if (slash <= 0) return null;
	return { machineId: id.slice(0, slash), localId: id.slice(slash + 1) };
}
