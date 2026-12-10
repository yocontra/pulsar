import { createHash } from "node:crypto";
import type { Store } from "../store.ts";
import { ACP_UNATTRIBUTED_MODEL } from "./prices.ts";
import {
	count,
	obj,
	prepareUpsertUsageHourly,
	runUpsertUsageHourly,
	withTransaction,
} from "./shared.ts";

// Only verified prompt totals reach this common validator. Vibe normalizes its
// cumulative counters in the bridge first.
// Other adapters use the same draft field for session totals. Native-backed
// harnesses remain exclusively on their own usage sources.
const PROMPT_USAGE_PROVIDERS = new Map([
	["opencode", "OpenCode"],
	["kilo", "Kilo"],
	["mistral-vibe", "@mistralai/mistral-vibe"],
]);

export function supportsAcpTurnUsage(harness: string, providerName?: string) {
	const name = PROMPT_USAGE_PROVIDERS.get(harness);
	return !!name && (providerName === undefined || providerName === name);
}

export function acpTurnUsage(harness: string, value: unknown) {
	const row = supportsAcpTurnUsage(harness) ? obj(value) : null;
	if (!row) return null;
	const input = count(row.inputTokens);
	const output = count(row.outputTokens);
	const total = count(row.totalTokens);
	const cachedRead = count(row.cachedReadTokens ?? 0);
	const thought = count(row.thoughtTokens ?? 0);
	const cachedWrite = count(row.cachedWriteTokens ?? 0);
	// These providers' input omits their explicit cache reads and writes. Keep only disjoint
	// counters that reconcile with the provider's published total. The wire
	// does not identify a write TTL, so do not invent one.
	if (
		input === null ||
		output === null ||
		cachedRead === null ||
		thought === null ||
		cachedWrite === null ||
		!total ||
		input + output + cachedRead + cachedWrite + thought !== total
	)
		return null;
	return {
		inputTokens: input,
		outputTokens: output,
		cachedReadTokens: cachedRead,
		cachedWriteTokens: cachedWrite,
		thoughtTokens: thought,
		totalTokens: total,
	};
}

export function storeAcpTurnUsage(
	store: Store,
	agent: { harness: string; sessionId: string; project: string | null },
	event: { id: unknown; at: unknown; usage: unknown },
	now = Date.now(),
): boolean {
	const usage = acpTurnUsage(agent.harness, event.usage);
	const { id, at } = event;
	const hourMs = 3_600_000;
	if (
		!usage ||
		typeof id !== "string" ||
		!/^[0-9a-f-]{36}$/.test(id) ||
		typeof at !== "number" ||
		!Number.isSafeInteger(at) ||
		at > now + 60_000 ||
		at < now - 90 * 24 * hourMs
	)
		return false;
	const hash = createHash("sha256")
		.update(JSON.stringify(["acp-turn", agent.harness, agent.sessionId, id]))
		.digest();
	const key = hash.readUIntBE(0, 6) * 16 + (hash[6]! >> 4);
	return withTransaction(store, (db) => {
		const first = db
			.prepare("INSERT OR IGNORE INTO usage_seen (key, at) VALUES (?, ?)")
			.run(key, at).changes;
		if (first)
			runUpsertUsageHourly(prepareUpsertUsageHourly(db), {
				hour: Math.floor(at / hourMs) * hourMs,
				harness: agent.harness,
				model: ACP_UNATTRIBUTED_MODEL,
				project: agent.project ?? "",
				session: agent.sessionId,
				input: usage.inputTokens,
				cacheRead: usage.cachedReadTokens,
				cacheWriteUnspecified: usage.cachedWriteTokens,
				output: usage.outputTokens + usage.thoughtTokens,
				records: 1,
			});
		return Boolean(first);
	});
}
