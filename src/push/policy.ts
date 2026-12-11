export const PUSH_INTERVALS = [1, 5, 15, 30] as const;
export const PUSH_CATEGORIES = [
	"questions",
	"permissions",
	"commands",
	"terminal",
	"failed",
	"finished",
	"limit",
	"security",
] as const;
export type PushCategory = (typeof PUSH_CATEGORIES)[number];
export interface PushPolicy {
	categories: Record<PushCategory, boolean>;
	minutes: (typeof PUSH_INTERVALS)[number];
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
			commands: true,
			terminal: true,
			failed: false,
			finished: false,
			limit: false,
			security: false,
		},
		minutes: 1,
		quiet: true,
		start: "09:00",
		end: "17:00",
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

const clocks = new Map<string, Intl.DateTimeFormat>();
export function isQuiet(p: PushPolicy, at: number) {
	if (!p.quiet) return false;
	let clock = clocks.get(p.timeZone);
	if (!clock) {
		clock = new Intl.DateTimeFormat("en-GB", {
			timeZone: p.timeZone,
			hour: "2-digit",
			minute: "2-digit",
			hourCycle: "h23",
		});
		if (clocks.size >= 64) clocks.clear();
		clocks.set(p.timeZone, clock);
	}
	const time = clock.format(at);
	return p.start < p.end
		? time >= p.start && time < p.end
		: time >= p.start || time < p.end;
}

const quietWindows = new Map<string, { from: number; until: number }>();

// Walk real minutes so a missing or repeated wall-clock hour follows the selected zone.
export function nextAllowed(p: PushPolicy, at: number) {
	if (!p.quiet) return at;
	const key = [p.timeZone, p.start, p.end].join("|");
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
