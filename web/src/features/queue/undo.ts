import { ProveCancelled } from "../../api/client.ts";
import type {
	AgentRow,
	QueueItem,
	SendRequest,
	SendResult,
} from "../../api/types.ts";
import { keys } from "../../data/keys.ts";
import { newClientId } from "../../data/mutations.ts";
import { sendDirect } from "../../data/outbox.ts";
import { queryClient } from "../../data/runtime.ts";
import { apiErrorText } from "../../lib/api-error.ts";
import { splitAttached } from "../../lib/attachments.ts";
import { addAgentDraftText } from "../../lib/composer-draft.ts";
import { toast, undoToast } from "../../lib/toast.ts";

/**
 * What a new send of a queued message cannot carry. The queue keeps the text
 * (with the paths of attached files) but not the image data, so the app
 * cannot attach an image again.
 */
export function lostOnUndo(body: string): "nothing" | "images" | "all" {
	const text = body.trim();
	if (/^Attached images?\.$/.test(text)) return "all";
	return splitAttached(text).files.some((f) => f.type.startsWith("image/"))
		? "images"
		: "nothing";
}

/** The toast after a removal, and whether it can offer Undo. */
export function removedNotice(item: QueueItem): {
	text: string;
	undo: boolean;
} {
	// A new send comes from this person, so only their own message can go back.
	if (!item.mine) return { text: "Message removed", undo: false };
	const lost = lostOnUndo(item.body);
	if (lost === "all")
		return {
			text: "Message removed. Its image cannot be put back.",
			undo: false,
		};
	if (lost === "images")
		return {
			text: "Message removed. Undo sends the text again, but does not attach the images again.",
			undo: true,
		};
	return { text: "Message removed", undo: true };
}

/** The same text, delivery mode and agent, as a new send. */
export const requeueRequest = (
	item: QueueItem,
	clientId: string,
): SendRequest => ({
	ids: [item.agentId],
	body: item.body,
	priority: item.priority,
	clientId,
});

const BAD = ["refused", "failed", "nacked", "expired", "dead"] as const;

interface Deps {
	send: (req: SendRequest) => Promise<SendResult>;
	say: (
		text: string,
		opts?: { tone?: "error" | "warning"; description?: string },
	) => void;
	/** Puts the text in the agent's message field. Returns an error or null. */
	keep: (agentId: string, text: string) => string | null;
	refresh: (agentId: string) => void;
	clientId: () => string;
}

const live: Deps = {
	send: (req) =>
		sendDirect(
			req,
			queryClient.getQueryData<AgentRow>(keys.agent(req.ids![0]!))?.name ??
				"the agent",
		),
	say: (text, opts) => void toast(text, opts),
	keep: (agentId, text) => addAgentDraftText(agentId, text),
	refresh: (agentId) =>
		void queryClient.invalidateQueries({ queryKey: keys.queue(agentId) }),
	clientId: newClientId,
};

/**
 * Undo of a removal. The daemon cannot restore a withdrawn message, so this
 * sends it again. When that does not work the text goes to the message field.
 */
export async function requeue(
	item: QueueItem,
	deps: Deps = live,
): Promise<"queued" | "sent" | "kept"> {
	const kept = (text: string, tone: "error" | "warning") => {
		const failed = deps.keep(item.agentId, item.body);
		deps.say(text, {
			tone,
			description: failed ?? "The text is in the message field.",
		});
		return "kept" as const;
	};
	try {
		const r = await deps.send(requeueRequest(item, deps.clientId()));
		if (!r.localQueued && (r.total === 0 || BAD.some((s) => r.counts[s])))
			return kept("Couldn't put the message back in the queue.", "error");
		const waits = Boolean(r.localQueued || r.counts.queued || r.counts.held);
		deps.say(waits ? "Message is back in the queue" : "Message sent");
		return waits ? "queued" : "sent";
	} catch (e) {
		if (e instanceof ProveCancelled)
			return kept("The message was not put back.", "warning");
		return kept(apiErrorText(e, "put the message back in the queue"), "error");
	} finally {
		deps.refresh(item.agentId);
	}
}

export function removedToast(item: QueueItem) {
	const notice = removedNotice(item);
	if (notice.undo) void undoToast(notice.text, () => void requeue(item));
	else void toast(notice.text);
}
