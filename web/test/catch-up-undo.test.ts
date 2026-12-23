import { describe, expect, test } from "bun:test";
import {
	offerUndo,
	type ReadUndo,
	runInChunks,
} from "../src/features/catch-up/bulk.ts";
import { apiErrorText } from "../src/lib/api-error.ts";

function deps() {
	const log: string[] = [];
	let undo: (() => void) | undefined;
	let fail = false;
	return {
		log,
		tapUndo: () => undo?.(),
		failNext: () => {
			fail = true;
		},
		d: {
			undoToast: (message: string, run: () => void) => {
				log.push(`toast:${message}`);
				undo = run;
			},
			unread: async (items: readonly ReadUndo[]) => {
				if (fail) throw new Error("no");
				log.push(`unread:${items.map((i) => `${i.id}@${i.at}<${i.prev}`)}`);
			},
			reload: () => log.push("reload"),
			failed: (message: string) => log.push(`failed:${message}`),
		},
	};
}
const settle = () => new Promise((r) => setTimeout(r, 0));

describe("catch-up mark read: undo", () => {
	test("a bulk mark read keeps what each save returned, for the undo", async () => {
		const { done, failed } = await runInChunks(
			[1, 2, 3, 4, 5],
			async (n) => {
				if (n === 3) throw new Error("no");
				return { id: `a${n}`, at: n * 10, prev: null };
			},
			undefined,
			2,
		);
		expect(failed).toEqual([3]);
		expect(done.map((d) => d.id)).toEqual(["a1", "a2", "a4", "a5"]);
	});

	test("Undo puts every saved mark back in one request, then loads the list", async () => {
		const t = deps();
		offerUndo(
			[
				{ id: "a", at: 20, prev: 10 },
				{ id: "b", at: 5, prev: null },
			],
			t.d,
		);
		expect(t.log).toEqual(["toast:2 updates marked read"]);
		t.tapUndo();
		await settle();
		expect(t.log.slice(1)).toEqual(["unread:a@20<10,b@5<null", "reload"]);
	});

	test("one item has its own words; nothing saved shows no toast", () => {
		const t = deps();
		offerUndo([], t.d);
		expect(t.log).toEqual([]);
		offerUndo([{ id: "a", at: 1, prev: null }], t.d);
		expect(t.log).toEqual(["toast:Update marked read"]);
	});

	test("a failed undo says that the updates are still read", async () => {
		const t = deps();
		offerUndo([{ id: "a", at: 1, prev: null }], t.d);
		t.failNext();
		t.tapUndo();
		await settle();
		expect(t.log.at(-1)).toBe(
			"failed:Couldn't undo. The updates are still marked read.",
		);
		expect(t.log).not.toContain("reload");
	});
});

describe("a sentence from the daemon", () => {
	const err = (status: number, code: string, message: string, said?: boolean) =>
		Object.assign(new Error(message), {
			kind: status === 403 ? "forbidden" : "http",
			status,
			code,
			body: { error: { code, message }, ...(said ? { said } : {}) },
		});

	test("is shown as it is when the daemon marks it `said`", () => {
		expect(
			apiErrorText(
				err(409, "conflict", "It already left for that machine.", true),
				"remove the message",
			),
		).toBe("Couldn't remove the message. It already left for that machine.");
		expect(
			apiErrorText(
				err(403, "forbidden", "You can edit only your own messages.", true),
				"save the message",
			),
		).toBe("Couldn't save the message. You can edit only your own messages.");
	});

	test("stays hidden without the mark", () => {
		expect(
			apiErrorText(err(409, "conflict", "revision mismatch 4 != 5"), "save"),
		).toBe(
			"Couldn't save. It changed while you worked. Refresh and try again.",
		);
	});
});
