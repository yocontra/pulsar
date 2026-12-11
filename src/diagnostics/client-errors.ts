export const CLIENT_ERROR_KINDS = [
	"boot",
	"chunk",
	"ionic",
	"module",
	"sw-register",
	"sw-install",
	"sw-activate",
] as const;
export type ClientErrorKind = (typeof CLIENT_ERROR_KINDS)[number];

export interface ClientErrorReport {
	kind: ClientErrorKind;
	build: string;
	urls: string[];
	error: { name: string; message: string };
	sw: {
		controller: string | null;
		state: string;
		caches: string[];
		failed: string[];
	};
	online: boolean;
	standalone: boolean;
	ua: string;
	route: string;
	reloaded: boolean;
	at: number;
}

export interface ClientErrorEntry extends ClientErrorReport {
	receivedAt: number;
}

export interface ClientErrorSummary {
	count: number;
	dropped: number;
	byBuild: Record<string, number>;
	byUrl: Record<string, number>;
	last: {
		receivedAt: number;
		kind: ClientErrorKind;
		build: string;
		url: string | null;
		error: string;
	} | null;
}

export const KEEP = 50;
export const PER_MINUTE = 30;

export function oneLine(s: string, max = 200): string {
	// biome-ignore lint/suspicious/noControlCharactersInRegex: stripping them
	const t = s.replace(/[\u0000-\u001f\u007f\u2028\u2029]+/g, " ").trim();
	return t.length > max ? `${t.slice(0, max - 1)}…` : t;
}

export function failingUrl(r: ClientErrorReport): string | null {
	const u = r.urls[0] ?? r.sw.failed[0]?.split(" ")[0];
	if (!u) return null;
	try {
		const p = new URL(u, "http://x");
		return p.pathname;
	} catch {
		return oneLine(u, 120);
	}
}

export function clientErrorLine(r: ClientErrorReport): string {
	const err = oneLine(`${r.error.name}: ${r.error.message}`, 200);
	const sw = `${r.sw.controller ?? "none"}/${r.sw.state}`;
	const failed = r.sw.failed.length
		? ` swfailed=${oneLine(r.sw.failed.join(","), 200)}`
		: "";
	return oneLine(
		`client load error: kind=${r.kind} build=${r.build} sw=${sw} url=${failingUrl(r) ?? "-"} err=${err} route=${r.route || "/"} online=${r.online} standalone=${r.standalone} reloaded=${r.reloaded} caches=${r.sw.caches.join(",") || "-"}${failed} ua=${oneLine(r.ua, 160)}`,
		900,
	);
}

export class ClientErrors {
	private readonly list: ClientErrorEntry[] = [];
	private window: number[] = [];
	private dropped = 0;
	private readonly now: () => number;

	constructor(now: () => number = Date.now) {
		this.now = now;
	}

	add(r: ClientErrorReport): boolean {
		const now = this.now();
		this.window = this.window.filter((t) => now - t < 60_000);
		if (this.window.length >= PER_MINUTE) {
			this.dropped++;
			return false;
		}
		this.window.push(now);
		this.list.push({ ...r, receivedAt: now });
		if (this.list.length > KEEP) this.list.shift();
		return true;
	}

	recent(): readonly ClientErrorEntry[] {
		return this.list;
	}

	summary(): ClientErrorSummary {
		const byBuild: Record<string, number> = {};
		const byUrl: Record<string, number> = {};
		for (const r of this.list) {
			byBuild[r.build] = (byBuild[r.build] ?? 0) + 1;
			const u = failingUrl(r) ?? "(unknown file)";
			byUrl[u] = (byUrl[u] ?? 0) + 1;
		}
		const l = this.list.at(-1);
		return {
			count: this.list.length,
			dropped: this.dropped,
			byBuild,
			byUrl,
			last: l
				? {
						receivedAt: l.receivedAt,
						kind: l.kind,
						build: l.build,
						url: failingUrl(l),
						error: oneLine(`${l.error.name}: ${l.error.message}`, 160),
					}
				: null,
		};
	}
}

function top(counts: Record<string, number>, n: number): string {
	const all = Object.entries(counts).sort((a, b) => b[1] - a[1]);
	const shown = all.slice(0, n).map(([k, v]) => `${k}: ${v}`);
	if (all.length > n) shown.push(`${all.length - n} more`);
	return shown.join(", ");
}

function ago(ms: number): string {
	const s = Math.max(0, Math.round(ms / 1000));
	if (s < 90) return `${s} s ago`;
	const m = Math.round(s / 60);
	if (m < 90) return `${m} min ago`;
	return `${Math.round(m / 60)} h ago`;
}

export function clientErrorNote(
	s: ClientErrorSummary | undefined,
	now = Date.now(),
): { text: string; fix: string } | null {
	if (!s || (!s.count && !s.dropped)) return null;
	const parts = [
		`recent app load errors: ${s.count} report(s)`,
		s.dropped ? `${s.dropped} more over the rate limit` : "",
	].filter(Boolean);
	let text = parts.join(", ");
	if (s.count) {
		text += `; by build: ${top(s.byBuild, 3)}; by file: ${top(s.byUrl, 3)}`;
		if (s.last)
			text += `; last ${ago(now - s.last.receivedAt)}: ${s.last.kind}, ${s.last.error}`;
	}
	return {
		text: oneLine(text, 480),
		fix: "each report is a `client load error` line in daemon.log",
	};
}
