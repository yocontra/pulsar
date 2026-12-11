/** Browser-pure helpers shared across `src/transcripts/`. Never import `node:*`. */

export function obj(value: unknown): Record<string, unknown> | null {
	return value && typeof value === "object" && !Array.isArray(value)
		? (value as Record<string, unknown>)
		: null;
}

export function rec(value: unknown): Record<string, unknown> {
	return obj(value) ?? {};
}

export function asStr(value: unknown): string {
	return typeof value === "string" ? value : "";
}

export function trimStr(value: unknown): string | undefined {
	return typeof value === "string" && value.trim() ? value : undefined;
}

export function strOrUndef(value: unknown): string | undefined {
	return typeof value === "string" ? value : undefined;
}

export function cut(text: string, max: number): string {
	return text.length > max ? `${text.slice(0, max - 1)}…` : text;
}

export function lineCount(text: unknown): number {
	if (typeof text !== "string" || text === "") return 0;
	return text.replace(/\n$/, "").split("\n").length;
}

export function pick(a: Record<string, unknown>, ...keys: string[]): string {
	for (const k of keys) {
		const s = asStr(a[k]);
		if (s) return s;
	}
	return "";
}
