import "./window-shim.ts";
import { describe, expect, test } from "bun:test";
import { galleryEvents } from "../mock/blocks.ts";
import type { TranscriptEvent } from "../src/api/types.ts";
import { buildItems } from "../src/data/items.ts";
import { registerPage } from "../src/lib/registry.tsx";
import { toMessages } from "../src/session/messages.ts";
import { TurnChanges } from "../src/session/TurnChanges.tsx";
import { TurnFileLink } from "../src/session/TurnFileLink.tsx";
import {
	type TurnChanges as Changes,
	turnChanges,
	turnSummaries,
} from "../src/session/turn-changes.ts";
import { html } from "./helpers.tsx";

const CWD = "/work/demo",
	summaries = (events: TranscriptEvent[], busy = false) =>
		turnSummaries(toMessages(buildItems(events)), CWD, busy),
	rows = (c: Changes | null | undefined) =>
		c?.files.map(
			(f) =>
				`${f.status} ${f.path} +${f.added} -${f.removed}${f.from ? ` from ${f.from}` : ""}`,
		),
	sec = (p: string) => galleryEvents().filter((e) => e.id.startsWith(`${p}:`));
let seq = 0;
const msg = (
	role: "user" | "assistant" | "system",
	text = "go",
	extra?: Partial<TranscriptEvent>,
): TranscriptEvent => ({
	id: `m${++seq}`,
	ts: seq,
	role,
	kind: role === "system" ? "system" : "text",
	text,
	...extra,
});
function call(
	name: string,
	input: unknown,
	result: (Partial<TranscriptEvent["tool"]> & { text?: string }) | null = {},
	extra: Partial<TranscriptEvent> = {},
): TranscriptEvent[] {
	const callId = `c${++seq}`,
		c: TranscriptEvent = {
			id: `call${seq}`,
			ts: seq,
			role: "assistant",
			kind: "tool_call",
			text: "",
			tool: { name, callId, input },
			...extra,
		};
	if (!result) return [c];
	const { text = "ok", ...tool } = result;
	return [
		c,
		{
			id: `res${seq}`,
			ts: seq,
			role: "user",
			kind: "tool_result",
			text,
			tool: { name, callId, ...tool },
			...(extra.sidechain ? { sidechain: extra.sidechain } : {}),
		},
	];
}

describe("turn changes", () => {
	test("gallery harnesses, totals invariant, OpenCode & turn boundaries", () => {
		const cl = [...summaries(sec("claude")).values()][0]!;
		expect([
			rows(cl),
			cl.added,
			cl.removed,
			cl.files.some((f) => f.path.includes("missing")),
			[...summaries(sec("codex")).values()].map(rows),
			[...summaries(sec("omp")).values()].map(rows),
		]).toEqual([
			[
				"modified src/auth/session.ts +3 -1",
				"modified src/auth/token.ts +2 -2",
				"added src/auth/lock.ts +8 -0",
				"modified notebooks/latency.ipynb +3 -0",
			],
			16,
			3,
			false,
			[
				[
					"modified src/net/retry.ts +1 -1",
					"added src/net/index.ts +1 -0",
					"deleted src/util/retry.js +0 -0",
					"modified src/net/layout.ts +2 -3",
					"modified src/net/capacity.ts +1 -1",
					"modified src/net/one.ts +1 -1",
				],
			],
			[["modified src/parse.ts +1 -1", "written src/fast.ts +1 -0"]],
		]);
		for (const t of summaries(galleryEvents()).values())
			for (const f of t.files) {
				const ls = f.items.filter((i) => "sign" in i);
				expect([
					ls.filter((i) => "sign" in i && i.sign === "+").length,
					ls.filter((i) => "sign" in i && i.sign === "-").length,
				]).toEqual([f.added, f.removed]);
			}

		const oc = turnChanges(
			buildItems([
				...call("edit", {
					filePath: `${CWD}/src/a.ts`,
					oldString: "let x = 1;",
					newString: "const x = 1;",
				}),
				...call("multiedit", {
					filePath: `${CWD}/src/b.ts`,
					edits: [
						{ filePath: `${CWD}/src/b.ts`, oldString: "a", newString: "b" },
						{ filePath: `${CWD}/src/b.ts`, oldString: "c", newString: "d\ne" },
					],
				}),
				...call("write", { filePath: `${CWD}/src/c.ts`, content: "x\ny\n" }),
				...call("patch", {
					patchText:
						"*** Begin Patch\n*** Update File: src/d.ts\n@@\n-old\n+new\n*** End Patch",
				}),
			]),
			CWD,
		);
		expect(rows(oc)).toEqual([
			"modified src/a.ts +1 -1",
			"modified src/b.ts +3 -2",
			"written src/c.ts +2 -0",
			"modified src/d.ts +1 -1",
		]);

		const ev = [
			msg("user"),
			...call("Edit", {
				file_path: `${CWD}/a.ts`,
				old_string: "1",
				new_string: "2",
			}),
			msg("system", "Compacted", { subtype: "compacted" }),
			...call("Write", { file_path: `${CWD}/b.ts`, content: "b" }),
			msg("assistant", "done"),
			msg("user"),
			...call("Edit", {
				file_path: `${CWD}/a.ts`,
				old_string: "2",
				new_string: "3",
			}),
			msg("assistant", "done"),
		];
		expect([
			[...summaries(ev).values()].map(rows),
			[...summaries(ev, true).values()].map(rows),
		]).toEqual([
			[["modified a.ts +1 -1", "written b.ts +1 -0"], ["modified a.ts +1 -1"]],
			[["modified a.ts +1 -1", "written b.ts +1 -0"]],
		]);
	});

	test("filtering, merge/move/subagents & TurnChanges UI", () => {
		const ed = (p: string) => ({
				file_path: `${CWD}/${p}`,
				old_string: "a",
				new_string: "b",
			}),
			[doneCall] = call(
				"edit",
				{ path: `${CWD}/a.ts`, oldText: "a", newText: "b" },
				null,
			);
		doneCall!.tool!.done = true;
		const merged = turnChanges(
				buildItems([
					...call("Edit", {
						file_path: `${CWD}/src/a.ts`,
						old_string: "1",
						new_string: "2",
					}),
					...call(
						"apply_patch",
						"*** Begin Patch\n*** Update File: src/a.ts\n@@ fn\n-2\n+3\n*** End Patch",
					),
					...call(
						"apply_patch",
						"*** Begin Patch\n*** Update File: src/old.ts\n*** Move to: src/new.ts\n@@\n-a\n+b\n*** End Patch",
					),
				]),
				CWD,
			),
			subEv = [
				msg("user"),
				...call("Task", { description: "fix", prompt: "fix" }),
			],
			res = subEv.pop()!;
		subEv.push(
			...call("Edit", ed("sub.ts"), {}, { sidechain: subEv[1]!.tool!.callId }),
			res,
		);
		expect([
			rows(
				turnChanges(
					buildItems([
						...call("Edit", ed("p.ts"), null),
						...call("Edit", ed("f.ts"), { isError: true }),
						...call("Edit", ed("d.ts"), { detail: { denied: true } }),
						...call("Edit", ed("ok.ts")),
					]),
					CWD,
				),
			),
			rows(turnChanges(buildItems([doneCall!]), CWD)),
			rows(merged),
			merged!.files[0]!.items.filter((i) => "hunk" in i).map(
				(h) => "hunk" in h && h.hunk,
			),
			[...summaries(subEv).values()].map(rows),
		]).toEqual([
			["modified ok.ts +1 -1"],
			["modified a.ts +1 -1"],
			["modified src/a.ts +2 -2", "moved src/new.ts +1 -1 from src/old.ts"],
			["Change 1", "@@ fn"],
			[["modified sub.ts +1 -1"]],
		]);

		const t = [...summaries(sec("claude")).values()][0]!,
			markup = html(<TurnChanges changes={t} layout="unified" />),
			off = registerPage({ name: "file", desktop: () => null });
		try {
			for (const s of ["Changed 4 files", "+16", "−3", 'data-turn-changes="4"'])
				expect(markup).toContain(s);
			expect(html(<TurnFileLink agentId="m:1" path="src/a.ts" />)).toContain(
				'aria-label="Open src/a.ts"',
			);
		} finally {
			off();
		}
	});
});
