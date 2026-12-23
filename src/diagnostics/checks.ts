import type {
	DiagCheck,
	DiagFacts,
	DiagHarness,
	DiagLevel,
	LocalDiagnostics,
} from "../http/wire.ts";
import { type Style, style } from "../style.ts";
import { clean, newer } from "../util.ts";

const MARK: Record<DiagLevel, string> = { ok: "✓", note: "·", bad: "✗" };

export function checkLine(
	c: Pick<DiagCheck, "level" | "text" | "fix">,
	s: Style = style,
) {
	if (!s.enabled)
		return `${MARK[c.level]} ${c.fix ? `${c.text}: ${c.fix}` : c.text}`;
	const fix = c.fix ? `${s.dim(": ")}${s.inlineCode(c.fix)}` : "";
	switch (c.level) {
		case "ok":
			return `${s.sym.ok} ${s.inlineCode(c.text)}${fix}`;
		case "bad":
			return `${s.sym.err} ${s.err(c.text)}${fix}`;
		case "note":
			return `${s.sym.note} ${s.dim(c.text)}${fix}`;
	}
}

export class Checks {
	readonly list: DiagCheck[] = [];
	group = "daemon";
	private readonly onAdd: ((c: DiagCheck) => void) | undefined;

	constructor(onAdd?: (c: DiagCheck) => void) {
		this.onAdd = onAdd;
	}

	private add(level: DiagLevel, text: string, fix?: string) {
		const c = { group: this.group, level, text, fix: fix ?? null };
		this.list.push(c);
		this.onAdd?.(c);
	}

	ok = (text: string) => this.add("ok", text);
	bad = (text: string, fix?: string) => this.add("bad", text, fix);
	note = (text: string, fix?: string) => this.add("note", text, fix);

	get problems(): number {
		return this.list.filter((c) => c.level === "bad").length;
	}
}

export interface DoctorJson {
	version: string;
	checks: DiagCheck[];
	facts: DiagFacts;
}

const SECRETS: RegExp[] = [
	/\btskey-[A-Za-z0-9-]+/g,
	/\b(?:gh[pousr]_|github_pat_)[A-Za-z0-9_]{16,}/g,
	/\bsk-[A-Za-z0-9_-]{16,}/g,
	/\bxox[abposr]-[A-Za-z0-9-]{10,}/g,
	/\bAKIA[0-9A-Z]{16}\b/g,
	/\bnpm_[A-Za-z0-9]{20,}/g,
	/\beyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}/g,
	/\b[A-Fa-f0-9]{32,}\b/g,
	/(?<![A-Za-z0-9+_./-])(?=[A-Za-z+_-]*\d)[A-Za-z0-9+_-]{40,}={0,2}(?![A-Za-z0-9+_./-])/g,
];

const reEscape = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

export function redact(text: string, home: string): string {
	let s = text;
	s = s.replace(
		/\b(bearer|basic)\s+(?!\[redacted\])[^\s"',;)\]}]+/gi,
		"$1 [redacted]",
	);
	s = s.replace(
		/\b([A-Za-z_-]*(?:token|secret|password|passwd|apikey|api_key|auth|key|sig|signature|credential)s?"?\s*[=:]\s*"?)(?!\[redacted\])[^\s"'&,;)\]}]+/gi,
		"$1[redacted]",
	);
	s = s.replace(
		/(\b[a-z][a-z0-9+.-]*:\/\/)[^/\s:@]+:[^/\s@]+@/gi,
		"$1[redacted]@",
	);
	if (home && home !== "/")
		s = s.replace(new RegExp(`${reEscape(home)}(?=/|\\b|$)`, "g"), "~");
	s = s.replace(/(^|[\s'"(=:])\/(?:Users|home)\/[^/\s'")]+/g, "$1~");
	for (const re of SECRETS) s = s.replace(re, "[redacted]");
	return s;
}

export function redactReport(
	r: LocalDiagnostics,
	home: string,
): LocalDiagnostics {
	const red = (v: string) => redact(v, home);
	const ts = r.facts.tailscale;
	return {
		...r,
		checks: r.checks.map((c) => ({
			...c,
			// The sentence comes after the redaction: a full stop right after a
			// secret would hide it from the patterns.
			text: checkSentence(red(c.text)),
			fix: c.fix === null ? null : fixSentence(red(c.fix)),
		})),
		facts: {
			...r.facts,
			tailscale: ts && { ...ts, version: ts.version && red(ts.version) },
			harnesses: r.facts.harnesses.map((h) => ({
				...h,
				version: h.version && red(h.version),
			})),
		},
	};
}

const LEVELS = new Set<DiagLevel>(["ok", "note", "bad"]);
const MAX_CHECKS = 200;

function text(v: unknown, max: number): string | null {
	return typeof v === "string" ? clean(v, max) || null : null;
}

function num(v: unknown, max: number): number | null {
	const n = Number(v);
	return v !== null && v !== "" && Number.isFinite(n)
		? Math.max(-max, Math.min(max, n))
		: null;
}

function obj(v: unknown): Record<string, unknown> {
	return v && typeof v === "object" && !Array.isArray(v)
		? (v as Record<string, unknown>)
		: {};
}

const PROGRAM =
	/^(?:pulsar|npx|bunx|bun|npm|tailscale|headscale|tmux|brew|sudo|systemctl|launchctl|git|chmod)\s+\S/;

/**
 * What is wrong, as a sentence for a person: a capital first letter and a
 * full stop. The first word stays as it is when it is not a plain word (a
 * machine name, a path, a version). Never longer than `max`.
 */
export function checkSentence(text: string, max = 500): string {
	const t = text.trim();
	if (!t) return t;
	const s = /^[a-z]+(?=[\s:,]|$)/.test(t)
		? t.charAt(0).toUpperCase() + t.slice(1)
		: t;
	return /[.!?…:]$/.test(s) || s.length >= max ? s : `${s}.`;
}

/**
 * What to do, as a sentence. A bare command becomes "Run `command`."; the
 * backticks stay, because the app and the CLI show them as code.
 */
export function fixSentence(fix: string, max = 300): string {
	const t = fix.trim();
	if (!t) return t;
	if (!t.includes("`") && PROGRAM.test(t) && t.length + 7 <= max)
		return `Run \`${t}\`.`;
	return checkSentence(t, max);
}

// The CLI keeps its short lines; the app gets sentences. `say` is for a report
// that is redacted already (from another machine). A local report gets its
// sentences in `redactReport`.
export function cleanChecks(v: unknown, say = false): DiagCheck[] {
	const out: DiagCheck[] = [];
	for (const raw of Array.isArray(v) ? v.slice(0, MAX_CHECKS) : []) {
		const c = obj(raw);
		const t = text(c.text, 500);
		if (!t || !LEVELS.has(c.level as DiagLevel)) continue;
		out.push({
			group: text(c.group, 40) ?? "other",
			level: c.level as DiagLevel,
			text: say ? checkSentence(t) : t,
			fix: say ? fixSentence(text(c.fix, 300) ?? "") || null : text(c.fix, 300),
		});
	}
	return out;
}

export function cleanFacts(v: unknown): DiagFacts {
	const f = obj(v);
	const ts = f.tailscale ? obj(f.tailscale) : null;
	const harnesses: DiagHarness[] = [];
	for (const raw of Array.isArray(f.harnesses)
		? f.harnesses.slice(0, 20)
		: []) {
		const h = obj(raw);
		const id = text(h.id, 40);
		if (!id) continue;
		harnesses.push({
			id,
			label: text(h.label, 40) ?? id,
			version: text(h.version, 60),
			configured: h.configured === true,
		});
	}
	return {
		tailscale: ts && {
			state: text(ts.state, 30) ?? "unknown",
			version: text(ts.version, 60),
			dnsName: text(ts.dnsName, 260),
			magicDns: typeof ts.magicDns === "boolean" ? ts.magicDns : null,
		},
		certDays: num(f.certDays, 100_000),
		harnesses,
	};
}

export function cleanLocalDiagnostics(v: unknown): LocalDiagnostics | null {
	const r = obj(v);
	const version = text(r.version, 40);
	if (!version || !Array.isArray(r.checks)) return null;
	const lag = r.eventLoop ? obj(r.eventLoop) : null;
	return {
		version,
		platform: text(r.platform, 20) ?? "unknown",
		uptimeS: Math.max(0, num(r.uptimeS, 1e9) ?? 0),
		agents: Math.max(0, Math.floor(num(r.agents, 1e6) ?? 0)),
		eventLoop: lag && {
			p99: Math.max(0, num(lag.p99, 1e7) ?? 0),
			max: Math.max(0, num(lag.max, 1e7) ?? 0),
			stalls: Math.max(0, Math.floor(num(lag.stalls, 1e9) ?? 0)),
		},
		checks: cleanChecks(r.checks, true),
		facts: cleanFacts(r.facts),
		checkedAt: Math.max(0, num(r.checkedAt, 1e15) ?? 0),
	};
}

export function versionSkew(
	machines: { name: string; version: string | null }[],
): { newest: string | null; upgrade: Map<string, string> } {
	let newest: string | null = null;
	for (const m of machines)
		if (m.version && (!newest || newer(m.version, newest))) newest = m.version;
	const upgrade = new Map<string, string>();
	if (newest)
		for (const m of machines)
			if (m.version && newer(newest, m.version))
				upgrade.set(
					m.name,
					`upgrade pulsar on ${m.name} (${m.version}; newest is ${newest})`,
				);
	return { newest, upgrade };
}
