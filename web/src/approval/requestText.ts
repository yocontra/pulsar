import type { AttentionItem } from "../api/types.ts";

const FIELDS = [
	"command",
	"CommandLine",
	"file_path",
	"Path",
	"TargetFile",
	"AbsolutePath",
	"path",
	"url",
] as const;

/** The command, path or URL that a permission request is about. */
export function requestText(item: AttentionItem): string | null {
	const input = (item.approval?.input ?? {}) as Record<string, unknown>;
	for (const key of FIELDS) {
		const v = input[key];
		if (typeof v === "string" && v) return v;
	}
	return null;
}

/**
 * That text cut to 160 characters. Both shells show it in the Inbox row, and
 * the Inbox filter searches it.
 */
export const requestDetail = (item: AttentionItem): string | null =>
	requestText(item)?.slice(0, 160) ?? null;
