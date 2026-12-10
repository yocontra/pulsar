import { homedir } from "node:os";
import { isAbsolute, join } from "node:path";
import { parseJsonSafe } from "../util.ts";
import type { UsageRecord } from "./parse.ts";
import { count, obj, validModel } from "./shared.ts";

export function qwenUsageDir() {
	const home = homedir();
	const root =
		process.env.QWEN_RUNTIME_DIR ||
		process.env.QWEN_HOME ||
		join(home, ".qwen");
	// A workspace-relative runtime directory has no single daemon-wide path.
	if (root === "~") return join(home, "usage");
	if (root.startsWith("~/")) return join(home, root.slice(2), "usage");
	return isAbsolute(root) ? join(root, "usage") : null;
}

const UUID = /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i;

/** One API response from Qwen Code's schema-v1 monthly token ledger. */
export function qwenUsageLine(line: string): UsageRecord | null {
	const row = obj(parseJsonSafe(line));
	if (row?.schemaVersion !== 1) return null;
	const { sessionId, model, timestamp, id, executionId, authType } = row;
	if (
		typeof sessionId !== "string" ||
		!UUID.test(sessionId) ||
		typeof id !== "string" ||
		!UUID.test(id) ||
		!validModel(model) ||
		model === "unknown" ||
		typeof timestamp !== "string"
	)
		return null;
	const t = Date.parse(timestamp);
	const input = count(row.inputTokens);
	const cacheRead = count(row.cachedTokens);
	const candidates = count(row.outputTokens);
	const thoughts = count(row.thoughtsTokens);
	const total = count(row.totalTokens);
	if (
		!Number.isFinite(t) ||
		!total ||
		input === null ||
		cacheRead === null ||
		cacheRead > input ||
		candidates === null ||
		thoughts === null
	)
		return null;
	// Qwen adapters differ on whether completion counters include reasoning.
	// Reconcile using the reported grand total and discard inconsistent rows.
	const output = total - input;
	if (output < candidates || output > candidates + thoughts) return null;
	const remainder = input - cacheRead;
	// Anthropic cache creation is folded into input and absent from this ledger.
	const unknownSplit = authType === "anthropic" || authType === "unknown";
	return {
		t,
		sessionId,
		dedupeId: `${sessionId}:${typeof executionId === "string" && UUID.test(executionId) ? executionId : id}`,
		model,
		input: unknownSplit ? 0 : remainder,
		...(unknownSplit && { inputUnspecified: remainder }),
		cacheRead,
		cacheWrite5m: 0,
		cacheWrite1h: 0,
		output,
	};
}
