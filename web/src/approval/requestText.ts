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

/**
 * The command, path or URL that a permission request asks for, cut to 160
 * characters. Null when the request has none. Both shells show this text in
 * the Inbox row, and the Inbox filter searches it.
 */
export function requestDetail(item: AttentionItem): string | null {
	const input = item.approval?.input as Record<string, unknown> | undefined;
	if (!input) return null;
	for (const key of FIELDS) {
		const v = input[key];
		if (typeof v === "string" && v) return v.length > 160 ? v.slice(0, 160) : v;
	}
	return null;
}
