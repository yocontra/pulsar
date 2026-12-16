export const PUSH_INTERVALS = [1, 3, 5, 15, 30] as const;
export const PUSH_CATEGORIES = [
	"questions",
	"permissions",
	"commands",
	"failed",
	"limit",
	"security",
] as const;
export type PushCategory = (typeof PUSH_CATEGORIES)[number];
export const PUSH_DAYS = [
	"Monday",
	"Tuesday",
	"Wednesday",
	"Thursday",
	"Friday",
	"Saturday",
	"Sunday",
] as const;
export interface PushPolicy {
	categories: Record<PushCategory, boolean>;
	minutes: (typeof PUSH_INTERVALS)[number];
	// Keep quiet-window boundaries on the wire for older clients.
	// Days are zero-based from Monday and refer to the start of delivery.
	days: number[];
	quiet: boolean;
	start: string;
	end: string;
	timeZone: string;
	followDevice: boolean;
}

export function defaultPolicy(timeZone: string): PushPolicy {
	return {
		categories: {
			questions: true,
			permissions: true,
			commands: false,
			failed: false,
			limit: false,
			security: false,
		},
		minutes: 3,
		quiet: true,
		days: [0, 1, 2, 3, 4],
		start: "17:00",
		end: "09:00",
		timeZone,
		followDevice: true,
	};
}

export function validZone(zone: string) {
	try {
		new Intl.DateTimeFormat("en", { timeZone: zone });
		return true;
	} catch {
		return false;
	}
}

// The old default blocked the exact hours intended for delivery. Preserve
// custom quiet windows, including overnight schedules, on all seven days.
export function normalizePolicy(p: PushPolicy): PushPolicy {
	const defaults = defaultPolicy(p.timeZone).categories;
	const rawCats = p.categories as
		| Partial<Record<PushCategory, boolean>>
		| undefined;
	const categories = Object.fromEntries(
		PUSH_CATEGORIES.map((c) => [
			c,
			typeof rawCats?.[c] === "boolean" ? rawCats[c] : defaults[c],
		]),
	) as Record<PushCategory, boolean>;
	const next = { ...p, categories };
	if (next.days?.length) return next;
	if (next.start === "09:00" && next.end === "17:00") {
		const { start, end, days } = defaultPolicy(next.timeZone);
		return { ...next, start, end, days };
	}
	return { ...next, days: PUSH_DAYS.map((_, i) => i) };
}

const clocks = new Map<string, Intl.DateTimeFormat>();
export function isQuiet(p: PushPolicy, at: number) {
	if (!p.quiet) return false;
	let clock = clocks.get(p.timeZone);
	if (!clock) {
		clock = new Intl.DateTimeFormat("en-GB", {
			timeZone: p.timeZone,
			weekday: "long",
			hour: "2-digit",
			minute: "2-digit",
			hourCycle: "h23",
		});
		if (clocks.size >= 64) clocks.clear();
		clocks.set(p.timeZone, clock);
	}
	const local = clock.format(at);
	const time = local.slice(-5);
	const day = PUSH_DAYS.findIndex((name) => local.startsWith(name));
	const { end: from, start: until } = p;
	const overnight = from > until;
	const inWindow = overnight
		? time >= from || time < until
		: time >= from && time < until;
	// After midnight an overnight window belongs to the preceding day.
	const owner = overnight && time < until ? (day + 6) % 7 : day;
	return !inWindow || !p.days.includes(owner);
}

const quietWindows = new Map<string, { from: number; until: number }>();

// Walk real minutes so a missing or repeated wall-clock hour follows the selected zone.
export function nextAllowed(p: PushPolicy, at: number) {
	if (!p.quiet) return at;
	const key = [p.timeZone, p.start, p.end, p.days].join("|");
	const cached = quietWindows.get(key);
	if (cached && at >= cached.from && at < cached.until) return cached.until;
	if (!isQuiet(p, at)) return at;
	let next = at - (at % 60000) + 60000;
	while (isQuiet(p, next)) next += 60000;
	if (quietWindows.size >= 64) quietWindows.clear();
	quietWindows.set(key, { from: at, until: next });
	return next;
}

// Expire offline pushes by the next batch, or the next quiet boundary if sooner.
export function pushTTL(p: PushPolicy, now: number) {
	const expires = now + p.minutes * 60000;
	if (p.quiet) {
		for (let at = now - (now % 60000) + 60000; at <= expires; at += 60000)
			if (isQuiet(p, at)) return Math.floor((at - now) / 1000);
	}
	return p.minutes * 60;
}
