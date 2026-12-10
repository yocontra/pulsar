import { createHash } from "node:crypto";
import { ANTIGRAVITY_SESSION_ID } from "./antigravity-ident.ts";
import {
	codexChildRecipient,
	codexParentMessage,
} from "./codex-child-message.ts";
import { KIMI_CHILD, KIMI_SESSION } from "./kimi-state.ts";
import { VIBE_CHILD_ID } from "./vibe-child-address.ts";

/** The attached driver uses the UUID as its key. Managed ACP hashes it. */
function antigravityChildRecipient(
	parentId: string,
	key: string,
	recipient: unknown,
): string | undefined {
	const localParent = parentId.slice(parentId.lastIndexOf("/") + 1);
	if (
		!localParent.startsWith("antigravity:") ||
		typeof recipient !== "string" ||
		recipient.length !== 36 ||
		!ANTIGRAVITY_SESSION_ID.test(recipient) ||
		localParent.slice("antigravity:".length).toLowerCase() ===
			recipient.toLowerCase()
	)
		return;
	if (
		key === recipient ||
		key === createHash("sha256").update(recipient).digest("hex")
	)
		return recipient;
}

function harnessOf(parentId: string) {
	return parentId.slice(parentId.lastIndexOf("/") + 1).split(":", 1)[0];
}

/** Validate the provider recipient against the exact child key, including over federation. */
export function parentMessageRecipient(
	parentId: string,
	key: string,
	recipient: unknown,
) {
	switch (harnessOf(parentId)) {
		case "antigravity":
			return antigravityChildRecipient(parentId, key, recipient);
		case "mistral-vibe":
			return typeof recipient === "string" &&
				VIBE_CHILD_ID.test(recipient) &&
				createHash("sha256").update(recipient).digest("hex") === key
				? recipient
				: undefined;
		case "codex":
			return codexChildRecipient(parentId, key, recipient);
		case "goose":
			if (
				/^goose:\d{8}_\d{1,16}$/.test(
					parentId.slice(parentId.lastIndexOf("/") + 1),
				) &&
				typeof recipient === "string" &&
				/^\d{8}_\d{1,16}$/.test(recipient) &&
				key === createHash("sha256").update(recipient).digest("hex")
			)
				return recipient;
			return undefined;
		case "qwen":
			if (
				/^qwen:[a-f\d]{8}(?:-[a-f\d]{4}){3}-[a-f\d]{12}$/i.test(
					parentId.slice(parentId.lastIndexOf("/") + 1),
				) &&
				typeof recipient === "string" &&
				/^[\w.-]{1,180}$/.test(recipient) &&
				key === createHash("sha256").update(recipient).digest("hex")
			)
				return recipient;
			return undefined;
		case "kimi":
			if (
				KIMI_SESSION.test(
					parentId.slice(parentId.lastIndexOf("/") + 1).slice(5),
				) &&
				typeof recipient === "string" &&
				KIMI_CHILD.test(recipient) &&
				key === recipient
			)
				return recipient;
			return undefined;
		case "claude":
			// Managed Claude's ACP ID is the provider's agent ID; the public
			// child key is its hash. Native teammate keys use a different route.
			if (
				typeof recipient === "string" &&
				/^[a-f0-9]{17}$/.test(recipient) &&
				key === createHash("sha256").update(recipient).digest("hex")
			)
				return recipient;
	}
}

/** The home node must also verify the upload owner, parent and child. */
export function parentMessageSupportsAttachments(
	parentId: string,
	done: boolean,
): boolean {
	switch (harnessOf(parentId)) {
		case "antigravity":
			return !done;
		case "claude":
		case "codex":
			return true;
		default:
			return false;
	}
}

export function parentMessageInstruction(
	parentId: string,
	key: string,
	raw: unknown,
	forwardAttachments = false,
): string | undefined {
	const recipient = parentMessageRecipient(parentId, key, raw);
	if (!recipient) return;
	const note = forwardAttachments
		? " Forward each Attached line as text. Leave file reads to the child."
		: "";
	switch (harnessOf(parentId)) {
		case "antigravity":
			return `Use Antigravity send_message with Recipient "${recipient}" to forward the following message to your subagent.${note}`;
		case "goose":
			return `Use the native delegate tool with resume "${recipient}" and the following text as instructions. Continue this existing child. If it is unavailable, report the failure.`;
		case "qwen":
			return `Use Qwen send_message with task_id "${recipient}" to forward the following message to the existing background task. If Qwen cannot continue it, report the failure.`;
		case "codex":
			return codexParentMessage(recipient) + note;
		case "claude":
			return (
				`Use SendMessage with the target Claude agent ID "${recipient}" as ` +
				"`to` to forward the following message to your subagent. Use the existing agent ID even if it has finished." +
				note
			);
	}
}
