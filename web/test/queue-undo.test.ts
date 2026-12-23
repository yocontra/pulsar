import { expect, test } from "bun:test";
import "./window-shim.ts";
import { ApiError, SendCancelled } from "../src/api/client.ts";
import type { QueueItem, SendRequest, SendResult } from "../src/api/types.ts";
import {
	lostOnUndo,
	removedNotice,
	requeue,
	requeueRequest,
} from "../src/features/queue/undo.ts";

const item = (over: Partial<QueueItem> = {}): QueueItem => ({
	messageId: "m_1",
	agentId: "studio/codex:1",
	from: { id: "user:me", name: "You" },
	mine: true,
	body: "Run the billing tests next",
	priority: "fyi",
	createdAt: 1,
	state: "next-turn",
	detail: null,
	attempt: 1,
	dueAt: null,
	where: "home",
	canWithdraw: true,
	canPromote: false,
	canEdit: true,
	why: {},
	...over,
});

const result = (counts: SendResult["counts"], total = 1): SendResult => ({
	total,
	machines: 1,
	breakdown: [],
	counts,
});

function rig(
	send: (req: SendRequest) => Promise<SendResult>,
	keepError?: string,
) {
	const said: { text: string; tone?: string; description?: string }[] = [];
	const kept: [string, string][] = [];
	const sent: SendRequest[] = [];
	const refreshed: string[] = [];
	return {
		said,
		kept,
		sent,
		refreshed,
		deps: {
			send: (req: SendRequest) => {
				sent.push(req);
				return send(req);
			},
			say: (text: string, o?: { tone?: string; description?: string }) =>
				void said.push({ text, ...o }),
			keep: (id: string, text: string) => {
				kept.push([id, text]);
				return keepError ?? null;
			},
			refresh: (id: string) => void refreshed.push(id),
			clientId: () => "c_new",
		},
	};
}

test("the toast offers Undo only when a new send gives the same message", () => {
	expect(removedNotice(item())).toEqual({
		text: "Message removed",
		undo: true,
	});
	expect(removedNotice(item({ mine: false }))).toEqual({
		text: "Message removed",
		undo: false,
	});
	const file = "See this\n\nAttached: /tmp/up/notes.txt (text/plain, 2 KB)";
	expect(lostOnUndo(file)).toBe("nothing");
	expect(removedNotice(item({ body: file })).undo).toBe(true);
	const image = "See this\n\nAttached: /tmp/up/shot.png (image/png, 2 KB)";
	expect(lostOnUndo(image)).toBe("images");
	expect(removedNotice(item({ body: image }))).toEqual({
		text: "Message removed. Undo sends the text again, but does not attach the images again.",
		undo: true,
	});
	expect(removedNotice(item({ body: "Attached image." }))).toEqual({
		text: "Message removed. Its image cannot be put back.",
		undo: false,
	});
});

test("Undo sends the same text, delivery mode and agent as a new message", async () => {
	expect(requeueRequest(item(), "c_1")).toEqual({
		ids: ["studio/codex:1"],
		body: "Run the billing tests next",
		priority: "fyi",
		clientId: "c_1",
	});
	const r = rig(async () => result({ queued: 1 }));
	expect(await requeue(item(), r.deps)).toBe("queued");
	expect(r.sent).toEqual([requeueRequest(item(), "c_new")]);
	expect(r.said).toEqual([{ text: "Message is back in the queue" }]);
	expect(r.kept).toEqual([]);
	expect(r.refreshed).toEqual(["studio/codex:1"]);

	const local = rig(async () => ({ ...result({}, 0), localQueued: true }));
	expect(await requeue(item(), local.deps)).toBe("queued");
	const now = rig(async () => result({ delivered: 1 }));
	expect(await requeue(item({ priority: "urgent" }), now.deps)).toBe("sent");
	expect(now.sent[0]!.priority).toBe("urgent");
	expect(now.said).toEqual([{ text: "Message sent" }]);
});

test("a failed Undo shows the error and keeps the text in the message field", async () => {
	const down = rig(async () => {
		throw new TypeError("Failed to fetch");
	});
	expect(await requeue(item(), down.deps)).toBe("kept");
	expect(down.kept).toEqual([["studio/codex:1", "Run the billing tests next"]]);
	expect(down.said).toHaveLength(1);
	expect(down.said[0]!.text).toStartWith(
		"Couldn't put the message back in the queue.",
	);
	expect(down.said[0]!.text).not.toContain("Failed to fetch");
	expect(down.said[0]).toMatchObject({
		tone: "error",
		description: "The text is in the message field.",
	});
	expect(down.refreshed).toEqual(["studio/codex:1"]);

	const said = rig(async () => {
		throw new ApiError("http", 409, {
			error: { code: "conflict", message: "The agent has ended." },
			said: true,
		} as never);
	});
	await requeue(item(), said.deps);
	expect(said.said[0]!.text).toContain("The agent has ended.");

	for (const counts of [{ refused: 1 }, { failed: 1 }, {}] as const) {
		const refused = rig(async () =>
			result(counts, Object.keys(counts).length ? 1 : 0),
		);
		expect(await requeue(item(), refused.deps)).toBe("kept");
		expect(refused.kept).toHaveLength(1);
		expect(refused.said[0]).toMatchObject({
			text: "Couldn't put the message back in the queue.",
			tone: "error",
		});
	}

	const cancelled = rig(async () => {
		throw new SendCancelled();
	});
	expect(await requeue(item(), cancelled.deps)).toBe("kept");
	expect(cancelled.said).toEqual([
		{
			text: "The message was not put back.",
			tone: "warning",
			description: "The text is in the message field.",
		},
	]);

	const full = rig(async () => {
		throw new TypeError("x");
	}, "Select fewer lines to fit the message limit.");
	await requeue(item(), full.deps);
	expect(full.said[0]!.description).toBe(
		"Select fewer lines to fit the message limit.",
	);
});
