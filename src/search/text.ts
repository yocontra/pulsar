export const MIN_WORD = 3;
export const MAX_TERMS = 8;
export const SNIPPET_CHARS = 160;

const WORD = /[\p{L}\p{N}]+/gu;
const MARKS = /\p{M}+/gu;

export function fold(word: string): string {
	return word.normalize("NFKD").replace(MARKS, "").toLowerCase();
}

export function words(text: string): string[] {
	return Array.from(text.matchAll(WORD), (m) => fold(m[0])).filter(Boolean);
}

function spans(text: string): { word: string; start: number; end: number }[] {
	return Array.from(text.matchAll(WORD), (m) => ({
		word: fold(m[0]),
		start: m.index,
		end: m.index + m[0].length,
	}));
}

export interface Query {
	terms: string[];
	/** Per term: the forms as typed (lower case), when folding changed them. */
	raw?: string[][];
	prefix: boolean;
	phrase: string;
}

export function parseQuery(q: string): Query | null {
	const terms = [...new Set(words(q))].slice(0, MAX_TERMS);
	if (!terms.some((t) => [...t].length >= MIN_WORD)) return null;
	const prefix = /[\p{L}\p{N}]$/u.test(q) && words(q).at(-1) === terms.at(-1);
	// The FTS5 tokenizer keeps marks that fold() removes ("файл", "검색"), so the
	// index holds the word as written. Keep those forms to match them too.
	const typed = new Map<string, Set<string>>();
	for (const m of q.matchAll(WORD)) {
		const lower = m[0].toLowerCase(),
			key = fold(m[0]);
		for (const form of [lower.normalize("NFC"), lower.normalize("NFD")])
			if (form !== key) typed.set(key, (typed.get(key) ?? new Set()).add(form));
	}
	const raw = terms.map((t) => [...(typed.get(t) ?? [])]);
	return { terms, raw, prefix, phrase: terms.join(" ") };
}

function matchesTerm(query: Query, i: number, word: string): boolean {
	const term = query.terms[i]!;
	if (word === term) return true;
	return query.prefix && i === query.terms.length - 1 && word.startsWith(term);
}

export function ftsExpression(query: Query): string {
	// FTS5 takes a space as AND between plain phrases only, not beside "(…)".
	const and = query.raw?.some((r) => r.length) ? " AND " : " ";
	return query.terms
		.map((t, i) => {
			const star = query.prefix && i === query.terms.length - 1 ? "*" : "";
			const forms = [t, ...(query.raw?.[i] ?? [])].map(
				(f) => `"${f.replaceAll('"', '""')}"${star}`,
			);
			return forms.length > 1 ? `(${forms.join(" OR ")})` : forms[0]!;
		})
		.join(and);
}

export function matches(query: Query, text: string): boolean {
	const ws = new Set(words(text));
	return query.terms.every((_, i) => {
		for (const w of ws) if (matchesTerm(query, i, w)) return true;
		return false;
	});
}

const DAY = 24 * 60 * 60 * 1000;

export function score(
	query: Query,
	doc: { text: string; ts: number; role: string },
	now: number,
): number {
	const folded = words(doc.text).join(" ");
	const age = Math.max(0, now - doc.ts);
	let s = 0.5 ** (age / (7 * DAY));
	if (query.terms.length > 1 && ` ${folded} `.includes(` ${query.phrase}`))
		s += 0.5;
	const whole = new Set(folded.split(" "));
	if (query.terms.every((t) => whole.has(t))) s += 0.25;
	if (doc.role === "user") s += 0.1;
	return Math.round(s * 1e6) / 1e6;
}

export function snippet(
	query: Query,
	text: string,
	size = SNIPPET_CHARS,
): { text: string; marks: [number, number][] } {
	const all = spans(text);
	const first = all.find((s) =>
		query.terms.some((_, i) => matchesTerm(query, i, s.word)),
	);
	let start = 0;
	let end = text.length;
	if (text.length > size) {
		const at = first?.start ?? 0;
		start = Math.max(0, at - Math.floor(size / 3));
		end = Math.min(text.length, start + size);
		start = Math.max(0, Math.min(start, end - size));
		if (start > 0) {
			const space = text.slice(start, at).search(/\s/);
			if (space >= 0) start += space + 1;
		}
		if (end < text.length) {
			const cut = text.slice(0, end).search(/\s\S*$/);
			if (cut > (first?.end ?? start)) end = cut;
		}
	}
	const body = text.slice(start, end).replace(/\s+/g, " ").trim();
	const out = (start > 0 ? "…" : "") + body + (end < text.length ? "…" : "");
	const marks: [number, number][] = [];
	for (const s of spans(out))
		if (query.terms.some((_, i) => matchesTerm(query, i, s.word)))
			marks.push([s.start, s.end]);
	return { text: out, marks };
}
