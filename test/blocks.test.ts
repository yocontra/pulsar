import { describe, expect, test } from "bun:test";
import { parseClaude } from "../src/harnesses/claude-transcript.ts";
import { parseCodex } from "../src/harnesses/codex-transcript.ts";
import { parsePi } from "../src/harnesses/pi-transcript.ts";
import {
	callLine,
	describeCall,
	patchFiles,
	questions,
	todos,
} from "../src/transcripts/describe.ts";
import { callEvent, toolDetail } from "../src/transcripts/summary.ts";
import { newParseState } from "../src/transcripts/types.ts";
import {
	claudeLog,
	codexLog,
	galleryEvents,
	ompLog,
} from "../web/mock/blocks.ts";

const events = galleryEvents(),
	call = (name: string, nth = 0) =>
		events.filter((e) => e.kind === "tool_call" && e.tool?.name === name)[nth];

describe("chat blocks", () => {
	test("redacts Pulsar sourceProof, strips Claude XML markup & preserves system/hidden/bounded facts", () => {
		const state = newParseState(),
			args = {
				to: "worker",
				body: "Check the result",
				sourceProof: "one-use-token",
			};
		for (const name of ["mcp__pulsar__send", "pulsar_send"]) {
			expect(
				callEvent(state, { id: name, ts: 1 }, name, name, args).tool?.input,
			).toEqual({ to: args.to, body: args.body });
			expect(JSON.stringify(state.calls.get(name))).not.toContain(
				args.sourceProof,
			);
		}
		expect(
			callEvent(state, { id: "foreign", ts: 1 }, "Other", "foreign", args).tool
				?.input,
		).toEqual(args);

		for (const t of events
			.filter((e) => e.role === "user")
			.map((e) => e.text)) {
			expect(t).not.toMatch(
				/<\/?(command-|bash-|local-command|system-reminder|task-notification|teammate-message)/,
			);
			expect(t).not.toMatch(/^\[Request interrupted/);
		}
		expect(
			events.find((e) => e.subtype === "command" && e.role === "user")?.text,
		).toBe("/review auth module");
		expect(
			events.find((e) => e.subtype === "shell" && e.role === "user")?.text,
		).toBe("git status --short");
		expect(
			events.find((e) => e.role === "peer" && e.from === "reviewer@demo")?.text,
		).toBe("Benchmarks look good, ship it.");

		const kinds = events
			.filter((e) => e.kind === "system")
			.map((e) => e.subtype ?? "");
		for (const s of [
			"interrupted",
			"compacted",
			"task",
			"command",
			"shell",
		] as const)
			expect(kinds).toContain(s);
		expect(
			events.filter((e) => e.subtype === "hidden").length,
		).toBeGreaterThanOrEqual(2);

		expect(call("Bash", 1)?.tool?.detail?.exitCode).toBe(1);
		expect(call("Bash", 2)?.tool?.detail?.timedOutMs).toBe(120000);
		expect(call("Bash", 3)?.tool?.detail?.background).toBe("bg_7");
		expect(call("Bash", 4)?.tool?.detail?.denied).toBe(true);
		expect(call("Bash", 5)?.tool?.detail?.interrupted).toBe(true);
		expect(call("WebSearch")?.tool?.detail?.links?.[1]?.title).toBe(
			"Async mutex patterns",
		);
		expect(call("AskUserQuestion")?.tool?.detail?.answers?.[0]?.answer).toBe(
			"Single flight",
		);

		for (const [n, k, want] of [
			[
				"WebSearch",
				0,
				'Searched the web for "promise mutex refresh token race" · 3 results',
			],
			["TodoWrite", 0, "Updated the plan · 2 of 4 done"],
			["apply_patch", 0, "Patched 3 files +2 −1"],
			[
				"mcp__tracker__create_issue",
				0,
				"Called tracker.create_issue · Refresh race in session.ts",
			],
			["Bash", 4, "Ran `git push --force` · denied"],
			["write", 0, "Wrote src/fast.ts (1 line)"],
		] as const)
			expect(call(n, k)?.tool?.summary).toBe(want);

		expect(
			events.find(
				(e) => e.id.startsWith("omp:") && e.notice?.type === "background_job",
			),
		).toMatchObject({
			subtype: "task",
			notice: { summary: "Background job bg_2 completed" },
			text: "bench <test> passed",
		});
		expect(
			events.find(
				(e) => e.kind === "tool_result" && e.tool?.name === "view_image",
			)?.images,
		).toHaveLength(1);
	});

	test("describeCall, todos/questions/patches, bounded URLs, edge states & mid-turn notices", () => {
		expect(describeCall("mcp__linear__create_issue", { title: "x" }).verb).toBe(
			"Called",
		);
		expect(
			callLine(
				describeCall("NotebookEdit", {
					notebook_path: "a.ipynb",
					edit_mode: "insert",
				}),
			),
		).toBe("Added a cell to a.ipynb");
		expect(
			callLine(describeCall("Bash", { command: "ls" }, { done: false })),
		).toBe("Running `ls`");
		expect(describeCall("mcp_pulsar_reply", {}).kind).toBe("mcp");
		expect(todos({ plan: [{ step: "a", status: "completed" }] })).toEqual([
			{ text: "a", status: "done" },
		]);
		expect(
			questions({
				questions: [{ question: "Q?", options: [{ label: "A" }] }],
			})[0]?.options[0]?.label,
		).toBe("A");
		expect(
			patchFiles(
				"*** Begin Patch\n*** Update File: a.ts\n@@\n-a\n+b\n*** Delete File: c.ts\n*** End Patch",
			).map((f) => [f.path, f.op]),
		).toEqual([
			["a.ts", "update"],
			["c.ts", "delete"],
		]);

		const many = JSON.stringify(
				Array.from({ length: 40 }, (_, i) => ({
					title: "t".repeat(500),
					url: `https://e.com/${i}`,
				})),
			),
			d = toolDetail("WebSearch", `Links: ${many}\n`, false);
		expect(d?.links?.length).toBe(10);
		expect((d?.links?.[0]?.title.length ?? 999) <= 120).toBe(true);
		expect(
			toolDetail(
				"WebSearch",
				'Links: [{"title":"x","url":"javascript:alert(1)"}]\n',
				false,
			)?.links,
		).toEqual([]);

		const text =
			'const RE = "Command timed out after 2m"; // running in background with ID: x';
		expect(toolDetail("Read", text, false)?.timedOutMs).toBeUndefined();
		expect(
			toolDetail("Grep", `a.ts:1:${text}`, false)?.background,
		).toBeUndefined();
		expect(toolDetail("Bash", "boom\nExit code 2", true)?.exitCode).toBe(2);

		expect(events.find((e) => /keep the PR small/.test(e.text))).toMatchObject({
			role: "peer",
			from: "lead",
		});
		expect(events.find((e) => /Context: 41% used/.test(e.text))).toMatchObject({
			subtype: "command",
		});
		expect(events.find((e) => /context only/.test(e.text))).toBeUndefined();
		for (const e of events)
			expect(e.text).not.toContain('{"type":"idle_notification"');
		expect(
			events.find((e) => e.notice?.type === "task_notification"),
		).toMatchObject({ kind: "system", subtype: "task" });
	});

	test.each([
		["claude", claudeLog, parseClaude],
		["codex", codexLog, parseCodex],
		["omp", ompLog, parsePi],
	] as const)(
		"%s: standalone line parse keeps identical event ids",
		(_, log, parse) => {
			const text = log(),
				whole = new Set(
					parse(text, newParseState({ atStart: false })).map((e) => e.id),
				),
				alone = new Set<string>();
			for (const line of text.split("\n"))
				for (const e of parse(line, newParseState({ atStart: false })))
					alone.add(e.id);
			expect([...alone].sort()).toEqual([...whole].sort());
		},
	);
});
