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

		for (const [n, k, want] of [
			[
				"WebSearch",
				0,
				'Searched the web for "promise mutex refresh token race" · 3 results',
			],
			["TodoWrite", 0, "Updated the plan · 2 of 4 done"],
			["apply_patch", 0, "Patched 3 files +2 −1"],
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
		expect([
			callLine(
				describeCall("NotebookEdit", {
					notebook_path: "a.ipynb",
					edit_mode: "insert",
				}),
			),
			callLine(describeCall("Bash", { command: "ls" }, { done: false })),
			describeCall("mcp_pulsar_reply", {}).kind,
			todos({ plan: [{ step: "a", status: "completed" }] }),
			questions({
				questions: [{ question: "Q?", options: [{ label: "A" }] }],
			})[0]?.options[0]?.label,
			patchFiles(
				"*** Begin Patch\n*** Update File: a.ts\n@@\n-a\n+b\n*** Delete File: c.ts\n*** End Patch",
			).map((f) => [f.path, f.op]),
		]).toEqual([
			"Added a cell to a.ipynb",
			"Running `ls`",
			"mcp",
			[{ text: "a", status: "done" }],
			"A",
			[
				["a.ts", "update"],
				["c.ts", "delete"],
			],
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
		expect([
			toolDetail("Read", text, false)?.timedOutMs,
			toolDetail("Bash", "boom\nExit code 2", true)?.exitCode,
			events.find((e) => /keep the PR small/.test(e.text))?.from,
			events.find((e) => /Context: 41% used/.test(e.text))?.subtype,
			events.find((e) => /context only/.test(e.text)),
			events.find((e) => e.notice?.type === "task_notification")?.subtype,
		]).toEqual([undefined, 2, "lead", "command", undefined, "task"]);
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

test("a patch with Windows line endings shows its files and clean lines", () => {
	const patch = [
		"*** Begin Patch",
		"*** Update File: a.ts",
		"*** Move to: b.ts",
		"@@",
		" same",
		"-a",
		"+b",
		"*** End Patch",
	].join("\r\n");
	expect(patchFiles(patch)).toEqual([
		{
			path: "a.ts",
			op: "update",
			moveTo: "b.ts",
			lines: ["@@", " same", "-a", "+b"],
			added: 1,
			removed: 1,
		},
	]);
});
