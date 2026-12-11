import type * as W from "../../src/http/wire.ts";
import { range } from "../../src/usage/index.ts";
import {
	costOf,
	normalizeModel,
	PRICE_FIELDS,
	type Price,
	priceFor,
	priceTable,
} from "../../src/usage/prices.ts";

const HOUR = 3_600_000;
const DAY = 24 * HOUR;
const SOURCES = [
	{ machine: "studio", harness: "claude", model: "claude-opus-5-5", scale: 9 },
	{ machine: "studio", harness: "codex", model: "acme-coder-9", scale: 5 },
	{ machine: "mbp-a", harness: "claude", model: "claude-sonnet-5-5", scale: 4 },
	{ machine: "desk", harness: "pi", model: "claude-haiku-5-5", scale: 2 },
	{ machine: "desk", harness: "pi", model: "qwen3.8:27b[local]", scale: 1 },
];
const MACHINES = [
	{ id: "studio", name: "studio", error: null },
	{ id: "mbp-a", name: "mbp-a", error: null },
	{ id: "mbp-b", name: "mbp-b", error: "mbp-b is asleep" },
	{ id: "desk", name: "desk", error: null },
];
let custom: Record<string, Price> = {};
let empty = false;
const defaultLimits = (
	now = Date.now(),
): (W.LimitState & { machine: string })[] => [
	{
		machine: "studio",
		harness: "codex",
		account: "codex",
		window: "m10080",
		label: "Weekly",
		usedPercent: 62,
		reached: false,
		resetsAt: now + 3 * DAY,
		at: now - 60_000,
		plan: "pro",
	},
];
let limits = defaultLimits();
let scale = 1;
let limitSettings: W.LimitSettings = { enabled: true, thresholds: [80, 95] };

export function mockUsage(o: {
	empty?: boolean;
	reset?: boolean;
	limits?: (W.LimitState & { machine: string })[];
	scale?: number;
}) {
	if (o.reset) {
		custom = {};
		empty = false;
		scale = 1;
		limits = defaultLimits();
		limitSettings = { enabled: true, thresholds: [80, 95] };
	}
	if (typeof o.empty === "boolean") empty = o.empty;
	if (Array.isArray(o.limits)) limits = o.limits;
	if (typeof o.scale === "number" && o.scale > 0) scale = o.scale;
	return { ok: true };
}
export const usageLimits = (): W.UsageLimits => ({
	limits,
	settings: limitSettings,
});

export function setLimitSettings(b: Partial<W.LimitSettings>): W.UsageLimits {
	if (Object.keys(b).some((k) => k !== "enabled" && k !== "thresholds"))
		throw new Error("enabled, thresholds");
	const next = { ...limitSettings };
	if (b.enabled !== undefined) {
		if (typeof b.enabled !== "boolean") throw new Error("enabled: a boolean");
		next.enabled = b.enabled;
	}
	if (b.thresholds !== undefined) {
		const t = b.thresholds;
		if (
			!Array.isArray(t) ||
			t.length < 1 ||
			t.length > 3 ||
			t.some((n) => !Number.isInteger(n) || n < 1 || n > 99)
		)
			throw new Error("thresholds: 1 to 3 whole percents from 1 to 99");
		next.thresholds = [...new Set(t)].sort((a, b) => a - b);
	}
	limitSettings = next;
	return usageLimits();
}

function amount(seed: number, t: number, hourly: boolean) {
	const d = new Date(t);
	const weekday = d.getUTCDay() === 0 || d.getUTCDay() === 6 ? 0.4 : 1;
	const wave = 0.6 + 0.4 * Math.sin(t / DAY + seed);
	if (!hourly) return weekday * wave;
	const h = d.getUTCHours();
	return (weekday * wave * (h >= 14 && h <= 23 ? 1 : 0.15)) / 10;
}

export const prices = (): W.UsagePrice[] =>
	[...priceTable(custom)]
		.filter((entry): entry is [string, Price] => entry[1] !== null)
		.map(([model, p]) => ({
			model,
			...p,
			source: (custom[model] ? "custom" : "default") as W.UsagePrice["source"],
		}))
		.sort((a, b) => a.model.localeCompare(b.model));

export function setPrice(model: string, price: Partial<Price> | null) {
	const key = normalizeModel(model);
	if (price === null) delete custom[key];
	else {
		const p = {} as Price;
		for (const f of PRICE_FIELDS) {
			const v = price[f];
			if (typeof v !== "number" || !(v >= 0 && v <= 10_000))
				throw new Error(`${f}: dollars per million tokens, 0 to 10000`);
			p[f] = v;
		}
		custom[key] = p;
	}
	return { prices: prices() };
}

export function usageReport(
	period: W.UsagePeriod,
	tz: number,
	now = Date.now(),
): W.UsageReport {
	const { from, bucket } = range(period, now, tz);
	const step = bucket === "hour" ? HOUR : DAY;
	const table = priceTable(custom);
	const rows: W.UsageRow[] = [];
	if (!empty)
		for (const [i, s] of SOURCES.entries())
			for (let t = from; t <= now; t += step) {
				const k = amount(i, t, bucket === "hour") * s.scale * scale;
				if (k <= 0.01) continue;
				const tokens = {
					input: Math.round(k * 40_000),
					cacheRead: Math.round(k * 9_000_000),
					cacheWrite5m: Math.round(k * 300_000),
					cacheWrite1h: Math.round(k * 60_000),
					output: Math.round(k * 120_000),
					records: Math.max(1, Math.round(k * 300)),
				};
				const p = priceFor(s.model, table, s.harness);
				rows.push({
					machine: s.machine,
					harness: s.harness,
					model: s.model,
					t,
					...tokens,
					cost: p ? costOf(tokens, p) : null,
				});
			}
	return {
		period,
		from,
		to: now,
		bucket,
		rows,
		sessions: empty
			? []
			: SOURCES.map((s, i) => ({
					machine: s.machine,
					harness: s.harness,
					count: 3 + i * 2,
				})),
		machines: MACHINES,
		prices: prices(),
		scannedAt: now - 20_000,
		scanning: false,
		limits,
		limitSettings,
	};
}

export function agentUsage(a: {
	id: string;
	harness: string;
	model: string | null;
}): W.AgentUsage {
	const n = [...a.id].reduce((x, c) => x + c.charCodeAt(0), 0);
	const tokens = {
		input: Math.round((2_000 + (n % 50) * 100) * scale),
		cacheRead: Math.round((400_000 + (n % 90) * 20_000) * scale),
		cacheWrite5m: Math.round(30_000 * scale),
		cacheWrite1h: 0,
		output: Math.round((8_000 + (n % 30) * 500) * scale),
		records: Math.round((20 + (n % 40)) * scale),
	};
	const model = a.model ?? "claude-opus-5-5";
	const p = priceFor(model, priceTable(custom), a.harness);
	return {
		agent: a.id,
		tokens,
		cost: p ? costOf(tokens, p) : null,
		context: a.harness.includes("codex")
			? { used: 120_000 + (n % 200) * 1000, window: 400_000 }
			: { used: 90_000, window: null },
		model,
		limits: limits
			.filter((l) => l.machine === "studio" && a.harness.includes(l.harness))
			.map(({ machine: _, ...l }) => l),
	};
}
