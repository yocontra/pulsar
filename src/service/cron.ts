import { fail } from "../rpc.ts";

interface FieldMatcher {
	wildcard: boolean;
	values: Set<number>;
}

const ALIASES: Record<string, string> = {
	"@yearly": "0 0 1 1 *",
	"@annually": "0 0 1 1 *",
	"@monthly": "0 0 1 * *",
	"@weekly": "0 0 * * 0",
	"@daily": "0 0 * * *",
	"@midnight": "0 0 * * *",
	"@hourly": "0 * * * *",
};

const EVERY_RE = /^@every\s+(\d+)\s*(s|sec|m|min|h|hr|d)$/i;

export function parseEveryMs(expr: string): number | null {
	const m = EVERY_RE.exec(expr.trim());
	if (!m) return null;
	const n = Number(m[1]);
	const unit = m[2]!.toLowerCase();
	const mult = unit.startsWith("s")
		? 1000
		: unit.startsWith("m")
			? 60_000
			: unit.startsWith("h")
				? 3_600_000
				: 86_400_000;
	const ms = n * mult;
	if (!Number.isSafeInteger(ms) || ms < 5_000 || ms > 365 * 86_400_000) {
		fail(
			"bad_request",
			`Invalid @every interval "${expr}" (must be between 5s and 365d).`,
		);
	}
	return ms;
}

function parseField(
	raw: string,
	min: number,
	max: number,
	label: string,
	wrap7 = false,
): FieldMatcher {
	const text = raw.trim();
	if (!text) fail("bad_request", `Empty cron ${label} field.`);
	if (text === "*") {
		const values = new Set<number>();
		for (let v = min; v <= max; v++) values.add(wrap7 && v === 7 ? 0 : v);
		return { wildcard: true, values };
	}
	const values = new Set<number>();
	for (const part of text.split(",")) {
		if (!part)
			fail("bad_request", `Empty token in cron "${raw}" for ${label}.`);
		const slashIdx = part.indexOf("/");
		const rangePart = slashIdx === -1 ? part : part.slice(0, slashIdx);
		const stepStr = slashIdx === -1 ? "" : part.slice(slashIdx + 1);
		if (!rangePart || (slashIdx !== -1 && !stepStr)) {
			fail("bad_request", `Invalid cron token "${part}" for ${label}.`);
		}
		const step = slashIdx === -1 ? 1 : Number(stepStr);
		if (!Number.isInteger(step) || step <= 0) {
			fail("bad_request", `Invalid cron step in "${part}" for ${label}.`);
		}
		let start: number;
		let end: number;
		if (rangePart === "*") {
			start = min;
			end = max;
		} else if (rangePart.includes("-")) {
			const [aRaw, bRaw, extra] = rangePart.split("-");
			if (extra !== undefined || !aRaw || !bRaw) {
				fail("bad_request", `Invalid cron range "${part}" for ${label}.`);
			}
			start = Number(aRaw);
			end = Number(bRaw);
		} else {
			start = Number(rangePart);
			end = slashIdx === -1 ? start : max;
		}
		if (
			!Number.isInteger(start) ||
			!Number.isInteger(end) ||
			start < min ||
			end > max ||
			start > end
		) {
			fail(
				"bad_request",
				`Cron value "${part}" out of bounds [${min}..${max}] for ${label}.`,
			);
		}
		for (let v = start; v <= end; v += step) {
			values.add(wrap7 && v === 7 ? 0 : v);
		}
	}
	return { wildcard: false, values };
}

interface ParsedCron {
	minute: FieldMatcher;
	hour: FieldMatcher;
	dom: FieldMatcher;
	mon: FieldMatcher;
	dow: FieldMatcher;
}

function parseCron(raw: string): ParsedCron {
	const trimmed = raw.trim().toLowerCase();
	const expanded = ALIASES[trimmed] ?? raw.trim();
	const parts = expanded.split(/\s+/);
	if (parts.length !== 5) {
		fail(
			"bad_request",
			`Invalid cron expression "${raw}": expected 5 fields (min hour dom mon dow), @hourly/@daily/@weekly, or @every <interval>.`,
		);
	}
	return {
		minute: parseField(parts[0]!, 0, 59, "minute"),
		hour: parseField(parts[1]!, 0, 23, "hour"),
		dom: parseField(parts[2]!, 1, 31, "day-of-month"),
		mon: parseField(parts[3]!, 1, 12, "month"),
		dow: parseField(parts[4]!, 0, 7, "day-of-week", true),
	};
}

export function validateCronExpr(expr: string): void {
	if (parseEveryMs(expr) !== null) return;
	parseCron(expr);
}

/** True in the second pass of an hour that the clock repeats. */
function isRepeatedTime(d: Date): boolean {
	const first = new Date(
		d.getFullYear(),
		d.getMonth(),
		d.getDate(),
		d.getHours(),
		d.getMinutes(),
	);
	return first.getTime() < d.getTime();
}

export function nextCronRun(expr: string, afterMs: number): number {
	const every = parseEveryMs(expr);
	if (every !== null) return afterMs + every;
	const spec = parseCron(expr);
	const start = new Date(Math.floor(afterMs / 60_000) * 60_000 + 60_000);
	const limitMs = afterMs + 1466 * 86_400_000;

	const d = new Date(start.getTime());
	while (d.getTime() <= limitMs) {
		const month = d.getMonth() + 1;
		if (!spec.mon.values.has(month)) {
			d.setMonth(d.getMonth() + 1, 1);
			d.setHours(0, 0, 0, 0);
			continue;
		}
		const domMatch = spec.dom.values.has(d.getDate());
		const dowMatch = spec.dow.values.has(d.getDay());
		const dayOk =
			spec.dom.wildcard || spec.dow.wildcard
				? domMatch && dowMatch
				: domMatch || dowMatch;
		if (!dayOk) {
			d.setDate(d.getDate() + 1);
			d.setHours(0, 0, 0, 0);
			continue;
		}
		if (!spec.hour.values.has(d.getHours())) {
			// Step in elapsed time: a local setter goes back to the first pass
			// of an hour that the clock repeats.
			d.setTime(d.getTime() + (60 - d.getMinutes()) * 60_000);
			continue;
		}
		if (
			!spec.minute.values.has(d.getMinutes()) ||
			(!spec.hour.wildcard && isRepeatedTime(d))
		) {
			d.setTime(d.getTime() + 60_000);
			continue;
		}
		return d.getTime();
	}
	fail(
		"bad_request",
		`Cron expression "${expr}" has no upcoming occurrence within 366 days.`,
	);
}
