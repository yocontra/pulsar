import { obj } from "./shared.ts";

function* newestFirst(tail: string): Generator<Record<string, unknown>> {
	const lines = tail.split("\n");
	for (let i = lines.length - 1; i >= 0; i--) {
		const line = lines[i]?.trim();
		if (!line?.startsWith("{")) continue;
		try {
			const v = obj(JSON.parse(line));
			if (v) yield v;
		} catch {}
	}
}

function claudePrompt(r: Record<string, unknown>): boolean {
	if (r.type !== "user" || r.isMeta === true) return false;
	const content = obj(r.message)?.content;
	if (typeof content === "string") return true;
	return (
		Array.isArray(content) &&
		!content.some((c) => obj(c)?.type === "tool_result")
	);
}

export function claudeTurnFailed(tail: string): boolean {
	for (const r of newestFirst(tail)) {
		if (r.isSidechain === true) continue;
		if (r.type === "assistant") return r.isApiErrorMessage === true;
		if (claudePrompt(r)) return false;
	}
	return false;
}

export function codexTurnFailed(tail: string): boolean {
	for (const r of newestFirst(tail)) {
		if (r.type !== "event_msg") continue;
		const p = obj(r.payload);
		switch (p?.type) {
			case "task_complete":
				return p.error !== undefined && p.error !== null;
			case "error":
				return true;
			case "turn_aborted":
			case "task_started":
				return false;
		}
	}
	return false;
}

export function piTurnFailed(tail: string): boolean {
	for (const r of newestFirst(tail)) {
		if (r.type !== "message") continue;
		const m = obj(r.message);
		if (m?.role === "assistant") return m.stopReason === "error";
		if (m?.role === "user") return false;
	}
	return false;
}

function contentText(content: unknown): string {
	if (typeof content === "string") return content;
	if (!Array.isArray(content)) return "";
	return content
		.map((c) => (obj(c)?.type === "text" ? String(obj(c)?.text ?? "") : ""))
		.join(" ");
}

export function turnError(tail: string): string | null {
	for (const r of newestFirst(tail)) {
		if (r.isSidechain === true) continue;
		if (r.type === "assistant" && r.isApiErrorMessage === true)
			return contentText(obj(r.message)?.content) || null;
		if (r.type === "event_msg") {
			const p = obj(r.payload);
			if (p?.type === "task_complete" && p.error != null)
				return typeof p.error === "string"
					? p.error
					: String(obj(p.error)?.message ?? "") || null;
			if (p?.type === "error") return String(p.message ?? "") || null;
		}
		if (r.type === "message") {
			const m = obj(r.message);
			if (m?.role === "assistant" && m.stopReason === "error")
				return typeof m.errorMessage === "string" ? m.errorMessage : null;
		}
	}
	return null;
}
