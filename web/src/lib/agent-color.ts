import type { NoticeColor } from "../api/types.ts";

export type AgentColor = NoticeColor;

export const AGENT_COLORS = [
	"red",
	"blue",
	"green",
	"yellow",
	"purple",
	"orange",
	"pink",
	"cyan",
] as const satisfies readonly AgentColor[];

export function isAgentColor(v: unknown): v is AgentColor {
	return AGENT_COLORS.includes(v as AgentColor);
}

export function nameKey(name: string): string {
	return name.replace(/\s+/g, " ").trim().toLowerCase();
}

function fnv(s: string): number {
	let h = 0x811c9dc5;
	for (let i = 0; i < s.length; i++) {
		h ^= s.charCodeAt(i);
		h = Math.imul(h, 0x01000193);
	}
	return h >>> 0;
}

export function hashedColor(name: string): AgentColor {
	return AGENT_COLORS[fnv(nameKey(name)) % AGENT_COLORS.length]!;
}

export function agentColor(o: {
	color?: string | null;
	name?: string | null;
}): AgentColor | null {
	if (isAgentColor(o.color)) return o.color;
	const n = o.name?.trim();
	return n ? hashedColor(n) : null;
}

export interface ColorRow {
	name: string;
	color?: string | null;
	callId?: string | null;
	state?: string;
	startedAt?: number;
}

function rowNamed(
	rows: ReadonlyArray<ColorRow> | undefined,
	key: string,
): ColorRow | undefined {
	let best: ColorRow | undefined;
	const rank = (r: ColorRow) => (r.state && r.state !== "done" ? 1 : 0);
	for (const r of rows ?? []) {
		if (nameKey(r.name) !== key) continue;
		if (
			!best ||
			rank(r) > rank(best) ||
			(rank(r) === rank(best) && (r.startedAt ?? 0) > (best.startedAt ?? 0))
		)
			best = r;
	}
	return best;
}

export interface ColorSources {
	rows?: ReadonlyArray<ColorRow>;
	senders?: ReadonlyMap<string, AgentColor>;
}

export function resolveColor(
	src: ColorSources,
	q: { name?: string | null; callId?: string | null },
): AgentColor | null {
	const byCall = q.callId
		? src.rows?.find((r) => r.callId === q.callId)
		: undefined;
	const key = q.name ? nameKey(q.name) : "";
	const row = byCall ?? (key ? rowNamed(src.rows, key) : undefined);
	const name = row?.name ?? q.name;
	if (!name?.trim()) return null;
	return agentColor({
		color: row?.color ?? src.senders?.get(nameKey(name)),
		name,
	});
}
