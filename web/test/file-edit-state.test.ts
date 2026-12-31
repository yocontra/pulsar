import { expect, test } from "bun:test";
import {
	type FileEditEvent,
	type FileEditState,
	fileEditTransition,
	startFile,
} from "../src/features/files/edit-state.ts";

const file = { text: "old", hash: "h1" };
const next = { text: "new", hash: "h2" };
const conflict = { kind: "conflict" } as const;
const error = { kind: "error", text: "Couldn't save this file." } as const;

const reading: FileEditState = { kind: "reading", file };
const clean: FileEditState = {
	kind: "editing",
	file,
	draft: "old",
	problem: null,
};
const refused: FileEditState = {
	kind: "editing",
	file,
	draft: "new",
	problem: conflict,
};
const saving: FileEditState = {
	kind: "saving",
	file,
	draft: "new",
	sent: "new",
};
const typedMore: FileEditState = { ...saving, draft: "newer" };

const edit: FileEditEvent = { type: "edit" };
const type: FileEditEvent = { type: "type", draft: "newer" };
const cancel: FileEditEvent = { type: "cancel" };
const save: FileEditEvent = { type: "save" };
const saved: FileEditEvent = { type: "saved", file: next };
const failed: FileEditEvent = { type: "save-failed", problem: error };
const cancelled: FileEditEvent = { type: "save-failed", problem: null };
const reload: FileEditEvent = { type: "reload" };
const changed: FileEditEvent = { type: "file-changed", file: next };

const table: [FileEditState, FileEditEvent, FileEditState | null][] = [
	[reading, edit, clean],
	[reading, type, null],
	[reading, cancel, null],
	[reading, save, null],
	[reading, saved, null],
	[reading, failed, null],
	[reading, cancelled, null],
	[reading, reload, null],
	[reading, changed, { kind: "reading", file: next }],

	[clean, edit, null],
	[clean, type, { ...clean, draft: "newer" }],
	[clean, cancel, reading],
	[clean, save, { kind: "saving", file, draft: "old", sent: "old" }],
	[clean, saved, null],
	[clean, failed, null],
	[clean, cancelled, null],
	[clean, reload, clean],
	// The editor keeps the version that the draft started from.
	[clean, changed, null],

	[refused, edit, null],
	[refused, type, { ...refused, draft: "newer" }],
	// The alert goes away with the editor.
	[refused, cancel, reading],
	[refused, save, saving],
	[refused, saved, null],
	[refused, failed, null],
	[refused, cancelled, null],
	[refused, reload, { ...refused, problem: null }],
	[refused, changed, null],

	[saving, edit, null],
	[saving, type, typedMore],
	[saving, cancel, null],
	[saving, save, null],
	[saving, saved, { kind: "reading", file: next }],
	[saving, failed, { ...refused, problem: error }],
	[saving, cancelled, { ...refused, problem: null }],
	[saving, reload, null],
	[saving, changed, null],

	[
		typedMore,
		saved,
		{ kind: "editing", file: next, draft: "newer", problem: null },
	],
	[
		typedMore,
		failed,
		{ kind: "editing", file, draft: "newer", problem: error },
	],
];

test("each state of the file editor with each event", () => {
	for (const [from, event, to] of table)
		expect([from, event, fileEditTransition(from, event)]).toEqual([
			from,
			event,
			to,
		]);
});

test("a file opens for reading or with a draft of its text", () => {
	expect(startFile(file, false)).toEqual(reading);
	expect(startFile(file, true)).toEqual(clean);
});
