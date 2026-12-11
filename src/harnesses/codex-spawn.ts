export const CODEX_THREAD_ID = /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i;
export function codexTaskAddress(value: unknown): string | undefined {
	return typeof value === "string" &&
		value.length <= 512 &&
		/^\/root(?:\/(?!root(?:\/|$))[a-z0-9_]+)+$/.test(value)
		? value
		: undefined;
}

export function codexSpawnRecipient(
	name: unknown,
	output: unknown,
	receivers?: unknown,
): string | undefined {
	if (name !== "spawn_agent" && name !== "spawnAgent") return;
	const result =
		output && typeof output === "object"
			? (output as Record<string, unknown>)
			: undefined;
	const id =
		Array.isArray(receivers) && receivers.length === 1
			? receivers[0]
			: result?.agent_id;
	if (typeof id === "string" && CODEX_THREAD_ID.test(id)) return id;
	return codexTaskAddress(result?.task_name);
}
