import "./window-shim.ts";
import { describe, expect, mock, test } from "bun:test";
import { readFileSync } from "node:fs";
import type { ReactNode } from "react";
import { HARNESSES } from "../../src/harness-catalog/catalog.ts";
import { describeCall } from "../../src/transcripts/describe.ts";
import { galleryEvents } from "../mock/blocks.ts";
import { buildItems, type Item } from "../src/data/items.ts";
import { html, text } from "./helpers.tsx";

mock.module("../src/render/message.tsx", () => ({
	MessageResponse: ({ children }: { children?: ReactNode }) => (
		<div className="md">{children}</div>
	),
}));
const { ToolCard } = await import("../src/session/ToolCard.tsx"),
	{ ReasoningRow, SystemRow } = await import("../src/session/Transcript.tsx"),
	{ default: AnsiText } = await import("../src/render/Ansi.tsx"),
	{ parseAnsi, stripAnsi } = await import("../src/render/ansi.ts"),
	{
		default: ToolBody,
		QuestionBody,
		SearchBody,
		editPairs,
		fileText,
		grepGroups,
	} = await import("../src/session/tools/bodies.tsx"),
	{ default: JsonView } = await import("../src/session/tools/JsonView.tsx"),
	{ default: NotebookCells } = await import(
		"../src/session/tools/Notebook.tsx"
	),
	{ readCells } = await import("../src/session/tools/notebook.ts"),
	{ DocumentCard, docFacts, size } = await import("../src/session/media.tsx"),
	{ HARNESS_UI, harnessUi } = await import("../src/harnesses/index.ts"),
	{ HARNESS_TOOL_CARDS } = await import(
		"../src/session/tools/harness-cards.ts"
	),
	{ HarnessGlyph, harnessKey } = await import("../src/ds/ui/agent-avatar.tsx");

const events = galleryEvents((id) => `/img/${id}`),
	tools = buildItems(events).filter(
		(i): i is Extract<Item, { t: "tool" }> => i.t === "tool",
	),
	byName = (name: string, nth = 0) =>
		tools.filter((t) => (t.call ?? t.result)?.tool?.name === name)[nth]!,
	head = (it: (typeof tools)[number]) => text(html(<ToolCard item={it} />)),
	body = (it: (typeof tools)[number]) => {
		const name = it.call?.tool?.name ?? it.result?.tool?.name ?? "tool",
			res = it.result;
		return html(
			<ToolBody
				name={name}
				input={it.call?.tool?.input}
				output={(res?.text ?? "").replace(/\[image\]/g, "").trim()}
				detail={res?.tool?.detail ?? it.call?.tool?.detail}
				isError={!!(res?.tool?.isError ?? it.call?.tool?.isError)}
				layout="unified"
				done={!!res}
				kind={describeCall(name, it.call?.tool?.input).kind}
				hasCall={!!it.call}
				truncated={res?.tool?.truncated}
			/>,
		);
	};

const EXPECT: Array<[string, number, RegExp]> = [
	["Read", 0, /ds-ln[^>]*>1<[\s\S]*getSession/],
	["Edit", 0, /class="[^"]*diff/],
	["MultiEdit", 0, /Edit 1 of 2[\s\S]*Edit 2 of 2/],
	["Write", 0, /export class Lock/],
	["NotebookEdit", 0, /Loading|ds-nb/],
	["Bash", 0, /ds-term[\s\S]*bun test auth/],
	["Bash", 1, /Exit 1/],
	["Bash", 2, /Timed out after 2 min/],
	["Bash", 3, /In background/],
	["Bash", 4, /permission was denied/],
	["Bash", 5, /Stopped before it finished/],
	["BashOutput", 0, /localhost:3000/],
	["KillShell", 0, /killed/],
	["Grep", 0, /ds-match-file[\s\S]*src\/middleware\.ts/],
	["Glob", 0, /ds-files[\s\S]*session\.test\.ts/],
	["LS", 0, /ds-files[\s\S]*lock\.ts/],
	["WebFetch", 0, /Looked for: How should a mutex/],
	[
		"WebSearch",
		0,
		/ds-results[\s\S]*docs\.example\.org[\s\S]*Async mutex patterns/,
	],
	["TodoWrite", 0, /t-done[\s\S]*t-active[\s\S]*t-todo/],
	["AskUserQuestion", 0, /is-chosen[\s\S]*Single flight/],
	["ExitPlanMode", 0, /You approved the plan/],
	["Skill", 0, /instructions went to the agent/],
	["SendMessage", 0, /ds-sent[\s\S]*Delivered/],
	["ToolSearch", 0, /ds-chips[\s\S]*WebSearch[\s\S]*WebFetch/],
	[
		"mcp__plugin_context-mode_context-mode__ctx_execute",
		0,
		/data-lang="python"[\s\S]*pathlib[\s\S]*Setup.md/,
	],
	[
		"mcp__context_mode__ctx_batch",
		0,
		/data-lang="bash"[\s\S]*git status[\s\S]*git diff[\s\S]*Changed files/,
	],
	[
		"mcp__Neon__run_sql",
		0,
		/data-lang="sql"[\s\S]*SELECT[\s\S]*Options[\s\S]*project_id[\s\S]*<td>42<\/td>/,
	],
	[
		"mcp__claude-in-chrome__browser_batch",
		0,
		/Navigate[\s\S]*Left click[\s\S]*Open installation guide/,
	],
	["mcp__tracker__create_issue", 0, /ds-args|Arguments/],
	["FrobnicateWidget", 0, /Arguments[\s\S]*Result/],
	["advisor", 0, /went to the agent only/],
	["Edit", 1, /tone-error[\s\S]*File does not exist/],
	["update_plan", 0, /Port first, then callers[\s\S]*t-done/],
	["exec_command", 0, /rg -n retry src/],
	["apply_patch", 0, /Changed[\s\S]*Added[\s\S]*Deleted/],
	["local_shell", 0, /bun test net/],
	["exec", 0, /git diff --stat[\s\S]*Show script[\s\S]*1 file changed/],
	["spawn_agent", 0, /The transcript stores this message encrypted/],
	["spawn_agent", 1, /Review the retry port/],
	["followup_task", 0, /Review is ready/],
	["eval", 0, /statistics/],
	["todo", 0, /Benchmark parse/],
	["ask", 0, /Ship the fast parser now\?[\s\S]*ship_now/],
	["web_search", 1, /tone-error|search provider unavailable/],
	["wait", 0, /BenchConfig/],
	["mcp__issue-desk__label_issue", 0, /ds-args[\s\S]*PARSE-7[\s\S]*Result/],
];

describe("chat blocks & harness adapters", () => {
	test("gallery tool bodies, headers, rows & lazy helpers", () => {
		for (const [name, nth, re] of EXPECT) {
			const h = body(byName(name, nth)),
				t = text(h);
			expect(h, `${name}#${nth}`).toMatch(re);
			expect(t).not.toMatch(/\[object Object\]|\bundefined\b/);
			expect(t).not.toContain("\u001b");
		}
		expect(body(byName("ask"))).not.toMatch(/<img|onerror/);
		const orphan = tools.find((t) => !t.call)!;
		expect([
			text(body(orphan)).includes("42 files checked"),
			head(orphan).includes("Tool result"),
			head(byName("WebSearch")).includes("Searched the web"),
			head(byName("TodoWrite")).includes("2 of 4 done"),
			head(byName("apply_patch")).includes("+2 −1"),
			head(byName("Bash", 4)).includes("Denied"),
			head(byName("Edit", 1)).includes("Failed"),
			html(<ToolCard item={byName("Bash", 4)} />).includes("is-denied"),
		]).toEqual([true, true, true, true, true, true, true, true]);
		expect(tools.map(head).join("\n")).not.toMatch(/Wrote\s+xd:\/\//);

		const sys = (sub: string) =>
			events.find((e) => e.kind === "system" && e.subtype === sub)!;
		for (const [sub, re] of [
			["interrupted", /is-interrupted[\s\S]*Interrupted/],
			["compacted", /Earlier messages were summarized/],
			["task", /ds-notice[\s\S]*completed/],
			["command", /Command output[\s\S]*Review started/],
			["shell", /Shell output/],
		] as const)
			expect(html(<SystemRow ev={sys(sub)} />)).toMatch(re);
		expect(html(<ReasoningRow text="" hidden ms={2000} />)).toMatch(
			/is-hidden[\s\S]*Thought for 2/,
		);
		expect(
			html(<ReasoningRow text="" harness="claude" ms={14000} />),
		).toContain("showThinkingSummaries");

		expect(
			parseAnsi(
				"\u001b[32m✓\u001b[0m ok \u001b[1;31mFAIL\u001b[0m\u001b]0;t\u0007",
			),
		).toEqual([
			{ text: "✓", fg: 2 },
			{ text: " ok " },
			{ text: "FAIL", bold: true, fg: 1 },
		]);
		expect(stripAnsi("10%\r100%\nnext")).toBe("100%\nnext");
		expect(html(<AnsiText text={"\u001b[31m<b>x</b>\u001b[0m"} />)).toMatch(
			/ansi-fg-1[\s\S]*&lt;b&gt;/,
		);
		expect(
			html(<JsonView value={{ id: "A-1", n: 2, ok: true, list: [1, 2] }} />),
		).toMatch(/ds-json-key[\s\S]*ds-json-num[\s\S]*ds-json-bool[\s\S]*2 items/);
		const cells = readCells(
			'<cell id="a">print(1)</cell id="a"><cell id="b"><cell_type>markdown</cell_type># Title</cell id="b">',
		);
		expect([
			cells.map((c) => c.type),
			html(<NotebookCells cells={cells} />).includes("Code"),
			fileText("<system-reminder>x</system-reminder>\n    10\ta\n    11\tb\n"),
			grepGroups("a.ts:1:x\na.ts:4:y\nb.ts:2:z")?.map((g) => g.matches.length),
			grepGroups("plain"),
			editPairs({ path: "x", old_string: "a", new_string: "b" }),
		]).toEqual([
			["code", "markdown"],
			true,
			{ text: "a\nb", start: 10 },
			[2, 1],
			null,
			[{ before: "a", after: "b" }],
		]);
	});

	test("media cards & harness UI adapters", () => {
		const pdf = html(
			<DocumentCard
				doc={{
					id: "d",
					mediaType: "application/pdf",
					url: "/x",
					name: "spec.pdf",
					pages: 2,
					bytes: 868,
				}}
			/>,
		);
		expect([
			size(868),
			size(1),
			size(1_284_501),
			docFacts({
				id: "d",
				mediaType: "application/pdf",
				url: "",
				pages: 1,
				bytes: 40_000,
			}),
			pdf.includes("PDF · 2 pages · 868 bytes"),
			pdf.includes('aria-label="Open spec.pdf"'),
			events.some((e) => e.documents?.[0]?.name === "refresh-flow.pdf"),
		]).toEqual([
			"868 bytes",
			"1 byte",
			"1.2 MB",
			"PDF · 1 page · 39 KB",
			true,
			true,
			true,
		]);

		const sprite = readFileSync(
			new URL("../public/harness-marks.svg", import.meta.url),
			"utf8",
		);
		expect([harnessUi("omp").name, harnessUi("pi").name]).toEqual([
			"OMP",
			"Pi",
		]);
		for (const { id } of HARNESSES) {
			const ui = harnessUi(id);
			expect([
				Boolean(ui.name),
				harnessKey(id),
				html(<HarnessGlyph harness={id} />).includes(`data-mark="${id}"`),
			]).toEqual([true, id, true]);
			if (ui.icon && "symbol" in ui.icon)
				expect(sprite).toContain(`<symbol id="${id}"`);
			else expect(ui.icon?.paths.length).toBeGreaterThan(0);
		}
		expect([
			new Set(HARNESS_UI.map((h) => h.id)).size === HARNESS_UI.length,
			harnessUi("aider"),
			html(<HarnessGlyph harness="claude" size={20} />).includes(
				'fill="currentColor"',
			),
			html(<HarnessGlyph harness="aider" />).includes(">A<"),
			HARNESS_TOOL_CARDS.get("omp")?.task?.kind,
		]).toEqual([true, { id: "aider" }, true, true, "task"]);
	});
});

test("Context Mode recognizes bare and namespaced calls without claiming other servers", async () => {
	const { mcpView } = await import("../src/session/tools/mcp.ts");
	const input = { language: "shell", code: "pwd" };
	for (const name of [
		"ctx_execute",
		"mcp__ctx_execute",
		"mcp_context-mode_ctx_execute",
		"mcp__context_mode__ctx_execute_file",
	]) {
		expect(mcpView(name, input)).toMatchObject({
			provider: "Context Mode",
			script: { lang: "bash", code: "pwd" },
		});
	}
	expect(mcpView("mcp__other__ctx_execute", input)?.script).toBeUndefined();
	expect(
		mcpView("ctx_search", { queries: ["alpha", "beta"] })?.queries,
	).toEqual(["alpha", "beta"]);
});

const tool = {
	name: "tool",
	isError: false,
	layout: "unified",
	done: true,
	hasCall: true,
} as const;

test("search results say how many files are not shown", () => {
	const search = (n: number) =>
		text(
			html(
				<SearchBody
					{...tool}
					kind="search"
					input={{}}
					output={Array.from({ length: n }, (_, i) => `f${i}.ts:1:x`).join(
						"\n",
					)}
				/>,
			),
		);
	expect(search(42)).toContain("and 2 more files");
	expect(search(41)).toContain("and 1 more file ");
	expect(search(40)).not.toContain("more file");
});

test("an answered question marks each choice and keeps other text", () => {
	const answered = (answer: string, labels: string[]) => {
		const h = html(
			<QuestionBody
				{...tool}
				kind="question"
				input={{
					questions: [
						{
							question: "What next?",
							multiSelect: true,
							options: labels.map((label) => ({ label })),
						},
					],
				}}
				output=""
				detail={{ answers: [{ question: "What next?", answer }] }}
			/>,
		);
		return {
			chosen: [...h.matchAll(/<li class="[^"]*is-chosen[\s\S]*?<\/li>/g)].map(
				(m) => text(m[0]).replace("(your answer)", "").trim(),
			),
			other: /You answered\s*([\s\S]*)/.exec(text(h))?.[1]?.trim(),
		};
	};
	const labels = ["Docs", "Tests", "Docs, changelog"];
	expect(answered("Tests, Docs, changelog", labels)).toEqual({
		chosen: ["Tests", "Docs, changelog"],
		other: undefined,
	});
	expect(answered("Tests, then stop", labels)).toEqual({
		chosen: ["Tests"],
		other: "then stop",
	});
	expect(answered("None of them", labels)).toEqual({
		chosen: [],
		other: "None of them",
	});
	expect(answered("Tests later", labels).chosen).toEqual([]);
});
