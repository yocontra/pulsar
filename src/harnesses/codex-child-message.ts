import { createHash } from "node:crypto";
import { CODEX_THREAD_ID } from "./codex-ident.ts";

export function codexChildRecipient(
	parentId: string,
	key: string,
	recipient: unknown,
): string | undefined {
	const parent = parentId.slice(parentId.lastIndexOf("/") + 1);
	if (
		!parent.startsWith("codex:") ||
		typeof recipient !== "string" ||
		!/^[a-f0-9]{64}$/.test(key)
	)
		return;
	const root = parent.slice("codex:".length);
	const prefix = `${root}:subagent:`;
	const thread = recipient.startsWith(prefix)
		? recipient.slice(prefix.length)
		: recipient;
	if (
		!CODEX_THREAD_ID.test(root) ||
		!CODEX_THREAD_ID.test(thread) ||
		root.toLowerCase() === thread.toLowerCase()
	)
		return;
	const session = prefix + thread;
	return createHash("sha256").update(session).digest("hex") === key
		? thread
		: undefined;
}

export function codexParentMessage(recipient: string): string {
	return `Use the Codex collaboration followup_task tool with target "${recipient}" and the message below to continue that exact subagent. If the tool or target is unavailable, report that the message could not be forwarded.`;
}
