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

const events = galleryEvents();
const call = (name: string, nth = 0) =>
	events.filter((e) => e.kind === "tool_call" && e.tool?.name === name)[nth];
const summary = (name: string, nth = 0) => call(name, nth)?.tool?.summary;

describe("chat blocks", () => {
	test("redacts Pulsar sourceProof, strips Claude XML markup & preserves system/hidden/bounded facts", () => {
		const state = newParseState();
		const args = {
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

		const kinds: string[] = events
			.filter((e) => e.kind === "system")
			.map((e) => e.subtype ?? "");
		for (const s of ["interrupted", "compacted", "task", "command", "shell"])
			expect(kinds).toContain(s);
		const hidden = events.filter((e) => e.subtype === "hidden");
		expect(hidden.length).toBeGreaterThanOrEqual(2);
		for (const e of hidden)
			expect(e).toMatchObject({ kind: "thinking", text: "" });

		expect(call("Bash", 1)?.tool?.detail).toMatchObject({ exitCode: 1 });
		expect(call("Bash", 2)?.tool?.detail).toMatchObject({ timedOutMs: 120000 });
		expect(call("Bash", 3)?.tool?.detail).toMatchObject({ background: "bg_7" });
		expect(call("Bash", 4)?.tool?.detail).toMatchObject({ denied: true });
		expect(call("Bash", 5)?.tool?.detail).toMatchObject({ interrupted: true });
		expect(call("WebSearch")?.tool?.detail?.links).toHaveLength(3);
		expect(call("WebSearch")?.tool?.detail?.links?.[1]?.title).toBe(
			"Async mutex patterns",
		);
		expect(call("AskUserQuestion")?.tool?.detail?.answers?.[0]?.answer).toBe(
			"Single flight",
		);
		expect(call("Grep")?.tool?.detail?.count).toBe(3);

		expect([
			summary("WebSearch"),
			summary("TodoWrite"),
			summary("update_plan"),
			summary("AskUserQuestion"),
			summary("apply_patch"),
			summary("mcp__tracker__create_issue"),
			summary("ToolSearch"),
			summary("local_shell"),
			summary("exec"),
			summary("web_search"),
			summary("Bash", 4),
			summary("write"),
		]).toEqual([
			'Searched the web for "promise mutex refresh token race" · 3 results',
			"Updated the plan · 2 of 4 done",
			"Updated the plan · 1 of 3 done",
			"Asked you: Which approach should the fix use? · “Single flight”",
			"Patched 3 files +2 −1",
			"Called tracker.create_issue · Refresh race in session.ts",
			'Loaded tools "WebSearch,WebFetch" · 2 tools',
			"Ran `bun test net` · exit 0",
			"Ran `git diff --stat`",
			'Searched the web for "typescript generic retry helper"',
			"Ran `git push --force` · denied",
			"Wrote src/fast.ts (1 line)",
		]);

		expect(
			events.find((e) => e.role === "peer" && e.from === "reviewer@demo")?.text,
		).toBe("Benchmarks look good, ship it.");
		expect(
			events.find(
				(e) => e.id.startsWith("omp:") && e.notice?.type === "background_job",
			),
		).toMatchObject({
			subtype: "task",
			notice: { summary: "Background job bg_2 completed" },
			text: "bench <test> passed",
		});
		expect(call("view_image")).toBeDefined();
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
		expect(callLine(describeCall("Glob", { pattern: "**/*.ts" }))).toBe(
			'Found files "**/*.ts"',
		);
		expect(
			callLine(describeCall("Bash", { command: "ls" }, { done: false })),
		).toBe("Running `ls`");
		expect(
			callLine(describeCall("eval", { language: "python", title: "Plot" })),
		).toBe("Ran Python Plot");
		expect(callLine(describeCall("SomethingNew", { widget: { id: 1 } }))).toBe(
			"Something new",
		);
		expect(describeCall("mcp_pulsar_reply", {}).kind).toBe("mcp");

		expect(todos({ plan: [{ step: "a", status: "completed" }] })).toEqual([
			{ text: "a", status: "done" },
		]);
		expect(todos({ list: [{ phase: "P", items: ["x", "y"] }] })).toHaveLength(
			2,
		);
		expect(
			questions({
				questions: [{ question: "Q?", options: [{ label: "A" }] }],
			})[0]?.options[0]?.label,
		).toBe("A");
		expect(
			patchFiles(
				"*** Begin Patch\n*** Update File: a.ts\n@@\n-a\n+b\n*** Delete File: c.ts\n*** End Patch",
			).map((f) => [f.path, f.op, f.added, f.removed]),
		).toEqual([
			["a.ts", "update", 1, 1],
			["c.ts", "delete", 0, 0],
		]);

		const many = JSON.stringify(
			Array.from({ length: 40 }, (_, i) => ({
				title: "t".repeat(500),
				url: `https://e.com/${i}`,
			})),
		);
		const d = toolDetail("WebSearch", `Links: ${many}\n`, false);
		expect([
			d?.links?.length,
			(d?.links?.[0]?.title.length ?? 999) <= 120,
		]).toEqual([10, true]);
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
		expect(
			toolDetail("Bash", "start\nlog: exit code 3 from child\ndone", false)
				?.exitCode,
		).toBeUndefined();
		expect(toolDetail("Bash", "boom\nExit code 2", true)?.exitCode).toBe(2);

		const t = (re: RegExp) => events.find((e) => re.test(e.text));
		expect(t(/^Also check this trace/)).toMatchObject({
			role: "user",
			kind: "text",
		});
		expect(t(/^Also check this trace/)?.text).not.toContain("pasted_content");
		expect(t(/keep the PR small/)).toMatchObject({
			role: "peer",
			from: "lead",
		});
		expect(t(/finished$/)).toMatchObject({ kind: "system", subtype: "task" });
		expect(t(/formatted 2 files/)).toMatchObject({ kind: "system" });
		expect(t(/Context: 41% used/)).toMatchObject({ subtype: "command" });
		expect(t(/Model switched/)).toMatchObject({ kind: "system" });
		expect(t(/context only/)).toBeUndefined();

		const team = events.filter((e) => e.notice && e.role === "peer");
		expect(team.map((e) => e.notice?.type)).toEqual([
			"message",
			"idle_notification",
			"message",
			"idle_notification",
			"idle_notification",
			"plan_approval_request",
			"message",
		]);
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
		(_name, log, parse) => {
			const text = log();
			const whole = new Set(
				parse(text, newParseState({ atStart: false })).map((e) => e.id),
			);
			const alone = new Set<string>();
			for (const line of text.split("\n"))
				for (const e of parse(line, newParseState({ atStart: false })))
					alone.add(e.id);
			expect([...alone].sort()).toEqual([...whole].sort());
		},
	);
});
