import { expect, test } from "bun:test";
import { randomUUID } from "node:crypto";
import { acpTurnUsage, supportsAcpTurnUsage } from "../src/usage/acp-turn.ts";
import { cleanAgentUsage, cleanLocalUsage } from "../src/usage/index.ts";
import { ACP_UNATTRIBUTED_MODEL } from "../src/usage/prices.ts";
import {
	agentClient,
	registration,
	rejectionOf,
	startDaemon,
} from "./helpers.ts";

const reading = {
	inputTokens: 18,
	outputTokens: 4,
	cachedReadTokens: 5,
	cachedWriteTokens: 9,
	totalTokens: 36,
};

test("only verified prompt usage contributes reconciled counts", () => {
	expect(acpTurnUsage("opencode", reading)).toMatchObject(reading);
	expect(acpTurnUsage("kilo", reading)).toMatchObject(reading);
	expect(supportsAcpTurnUsage("kilo", "Kilo")).toBe(true);
	expect(supportsAcpTurnUsage("kilo", "OpenCode")).toBe(false);
	for (const harness of [
		"claude",
		"codex",
		"antigravity",
		"omp",
		"pi",
		"qwen",
		"goose",
		"kimi",
	])
		expect(acpTurnUsage(harness, reading)).toBeNull();
	for (const value of [
		{ used: 9000, size: 10000, cost: { currency: "USD", amount: 8 } },
		{ ...reading, totalTokens: 23 },
		{ ...reading, inputTokens: Infinity },
		{ ...reading, cachedReadTokens: "5" },
		{ ...reading, cachedWriteTokens: 1 },
		{ ...reading, cachedWriteTokens: -1 },
	])
		expect(acpTurnUsage("opencode", value)).toBeNull();
});

test.each(["opencode", "kilo", "mistral-vibe"])(
	"%s prompt totals are exact and unpriced",
	checkUsage,
);

async function checkUsage(harness: string) {
	const { daemon, cleanup } = await startDaemon();
	const sessionId = `ses_${randomUUID()}`;
	const owned = await agentClient(
		registration({ harness, sessionId, meta: { acp: "1" } }),
	);
	const native = await agentClient(registration({ harness }));
	const usage = daemon.service.usage;
	const event = { id: randomUUID(), at: Date.now(), usage: reading };
	try {
		expect(
			await rejectionOf(native.client.call("acp.usage.turn", event)),
		).toMatchObject({
			code: "forbidden",
		});
		await owned.client.call("acp.usage.turn", event);
		await owned.client.call("acp.usage.turn", event);
		await owned.client.call("acp.usage.turn", {
			...event,
			id: randomUUID(),
			usage: { inputTokens: 35, outputTokens: 7, totalTokens: 42 },
		});
		const agent = daemon.service.registry.find(owned.agent.id)!;
		const perAgent = cleanAgentUsage(await usage.localAgent(agent));
		expect(perAgent.tokens).toMatchObject({
			input: 53,
			cacheRead: 5,
			cacheWrite5m: 0,
			cacheWrite1h: 0,
			cacheWriteUnspecified: 9,
			output: 11,
			records: 2,
		});
		expect(usage.priceAgent(agent.id, perAgent)).toMatchObject({
			cost: null,
			tokenSources: ["reported"],
			costSources: ["unavailable"],
		});
		expect(cleanLocalUsage(usage.local("24h", 0))?.rows).toMatchObject([
			{
				harness,
				model: ACP_UNATTRIBUTED_MODEL,
				records: 2,
				cacheWriteUnspecified: 9,
			},
		]);
		const report = await usage.report(
			"24h",
			0,
			{ id: "self", name: "Self" },
			null,
		);
		expect(report.rows).toMatchObject([
			{ cost: null, model: ACP_UNATTRIBUTED_MODEL },
		]);
	} finally {
		owned.client.close();
		native.client.close();
		await daemon.stop();
		cleanup();
	}
}
