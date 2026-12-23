import { count, obj } from "../util.ts";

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
