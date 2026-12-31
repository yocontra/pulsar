import { afterAll, beforeEach, expect, test } from "bun:test";
import type { AttachmentSaved } from "../src/api/types.ts";
import { ComposerDraft, moveDraft } from "../src/lib/composer-draft.ts";

const g = globalThis as { sessionStorage?: unknown };
const before = g.sessionStorage;
beforeEach(() => {
	const items = new Map<string, string>();
	g.sessionStorage = {
		getItem: (k: string) => items.get(k) ?? null,
		setItem: (k: string, v: string) => void items.set(k, v),
		removeItem: (k: string) => void items.delete(k),
	};
});
afterAll(() => {
	g.sessionStorage = before;
});

const file = (name: string) =>
	({ name, size: 1, type: "text/plain", path: `/x/${name}` }) as never;
const open = (key: string) => ComposerDraft.open(key, null);
function type(draft: ComposerDraft, text: string) {
	draft.text = text;
	return draft.checkpoint().revision;
}
function send(draft: ComposerDraft) {
	const { revision } = draft.checkpoint();
	draft.detach();
	draft.clear();
	return revision;
}
function attach(draft: ComposerDraft, name: string) {
	draft.add({
		key: name,
		name,
		size: 1,
		image: false,
		preview: null,
		state: "done",
		progress: 1,
		error: null,
		saved: file(name) as AttachmentSaved,
	});
}

test("a cancelled send comes back in front of the text typed since", () => {
	const draft = open("typed");
	attach(draft, "one.txt");
	type(draft, "first message");
	const sent = send(draft);
	type(draft, "x");
	attach(draft, "two.txt");

	expect(draft.restoreDetached(sent)).toBe(true);
	expect(draft.text).toBe("first message\n\nx");
	expect(draft.ready().map((f) => f.name)).toEqual(["one.txt", "two.txt"]);
	expect(new Set(draft.files.value.map((f) => f.key)).size).toBe(2);
	expect(open("typed").text).toBe("first message\n\nx");
});

test("a cancelled send comes back when nothing was typed, or it was erased", () => {
	const draft = open("empty");
	type(draft, "first");
	expect(draft.restoreDetached(send(draft))).toBe(true);
	expect(draft.text).toBe("first");
	const sent = send(draft);
	type(draft, "x");
	type(draft, "");
	expect(draft.restoreDetached(sent)).toBe(true);
	expect(open("empty").text).toBe("first");
});

test("a cancelled send comes back while a second one is on its way", () => {
	const draft = open("second");
	type(draft, "first");
	const first = send(draft);
	type(draft, "second");
	const second = send(draft);
	expect(draft.restoreDetached(first)).toBe(true);
	expect(draft.text).toBe("first");
	draft.accept(second);
	expect(open("second").text).toBe("first");
});

test("a cancelled send joins a draft typed in a page opened since", () => {
	const old = open("reopened");
	type(old, "first");
	const sent = send(old);
	type(open("reopened"), "newer");
	expect(old.restoreDetached(sent)).toBe(true);
	expect(open("reopened").text).toBe("first\n\nnewer");
	expect(old.restoreDetached(sent)).toBe(false);
});

test("a send with a file stays stored until it is accepted", () => {
	const draft = open("file");
	const off = draft.watch(() => draft.checkpoint());
	attach(draft, "one.txt");
	type(draft, "with a file");
	const sent = send(draft);
	expect(JSON.parse(sessionStorage.getItem("pulsar:draft:file")!).text).toBe(
		"with a file",
	);
	expect(draft.restoreDetached(sent)).toBe(true);
	expect(draft.text).toBe("with a file");
	expect(draft.ready().map((f) => f.name)).toEqual(["one.txt"]);
	off();
});

test("a draft moves to a new set of recipients, with its files", () => {
	const draft = open("a,b");
	type(draft, "hello");
	attach(draft, "one.txt");
	draft.add({
		key: "up",
		file: new File(["x"], "up.txt"),
		name: "up.txt",
		size: 1,
		image: false,
		preview: null,
		state: "uploading",
		progress: 0,
		error: null,
		saved: null,
	});
	moveDraft("a,b", "a");
	const moved = open("a");
	expect(moved).toBe(draft);
	expect(moved.text).toBe("hello");
	moved.update("up", {
		state: "done",
		saved: file("up.txt") as AttachmentSaved,
	});
	expect(
		open("a")
			.ready()
			.map((f) => f.name),
	).toEqual(["one.txt", "up.txt"]);
	expect(open("a,b").text).toBe("");

	type(open("c"), "mine");
	moveDraft("a", "c");
	expect(open("c").text).toBe("mine");
	expect(open("a").text).toBe("hello");
});
