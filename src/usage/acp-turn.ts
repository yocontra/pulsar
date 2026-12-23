import { createHash } from "node:crypto";
import {
	acpTurnUsage,
	supportsAcpTurnUsage,
} from "../harnesses/acp-turn-usage.ts";
import type { Store } from "../store.ts";
import { ACP_UNATTRIBUTED_MODEL } from "../usage-prices.ts";
import {
	prepareUpsertUsageHourly,
	runUpsertUsageHourly,
	withTransaction,
} from "./shared.ts";

export { acpTurnUsage, supportsAcpTurnUsage };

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
