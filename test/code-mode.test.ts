import { expect, test } from "bun:test";
import { commandRun, execCalls, soleTool } from "../src/transcripts/command.ts";
import { describeCall } from "../src/transcripts/describe.ts";
import { isFileEdit, pieces } from "../src/transcripts/edit-pieces.ts";
import { callTouches } from "../src/transcripts/touches.ts";

const EDITS = `await eval(load("edit"))({
"workers/datasets/layout.ts":[["  nodes: number;\\n  peak: number;",\`  // Root first.
  levels: number[];\`],["  const nodes = layout","    !fences ||",\`  const levels = [];
\`]],
"workers/joins/capacity.ts":[["checkLayout, maxBranch, type","checkLayout, type"]]
})
await eval(load('quick'))(\`rg -n 'levels' workers|tail -7;tail -3 "$base/a.log"\`,261)`;

test("a script of file edits is described and listed as those edits", () => {
	expect(execCalls(EDITS)).toEqual([
		{
			tool: "edit",
			input: {
				file_path: "workers/datasets/layout.ts",
				edits: [
					{
						old_string: "  nodes: number;\n  peak: number;",
						new_string: "  // Root first.\n  levels: number[];",
					},
					{
						old_string: "  const nodes = layout\n⋯\n    !fences ||",
						new_string: "  const levels = [];\n    !fences ||",
					},
				],
			},
		},
		{
			tool: "edit",
			input: {
				file_path: "workers/joins/capacity.ts",
				edits: [
					{
						old_string: "checkLayout, maxBranch, type",
						new_string: "checkLayout, type",
					},
				],
			},
		},
		{ cmd: `rg -n 'levels' workers|tail -7;tail -3 "$base/a.log"` },
	]);
	expect(describeCall("exec", EDITS)).toEqual({
		kind: "edit",
		verb: "Edited",
		target: { as: "text", text: "2 files" },
		facts: ["+1 more"],
	});
	expect(isFileEdit("exec", undefined, EDITS)).toBe(true);
	expect(pieces("exec", EDITS).map((p) => [p.path, p.hunks.length])).toEqual([
		["workers/datasets/layout.ts", 2],
		["workers/joins/capacity.ts", 1],
	]);
	expect(callTouches("exec", EDITS, "/w")).toEqual([
		{ path: "/w/workers/datasets/layout.ts", verb: "Edited" },
		{ path: "/w/workers/joins/capacity.ts", verb: "Edited" },
	]);
});

const PATCH =
	"*** Begin Patch\n*** Update File: a.ts\n@@\n-a\n+b\\n\n*** End Patch";

test.each([
	[`text(await tools.apply_patch(String.raw\`${PATCH}\`))`, PATCH],
	[`await eval(load("p"))(${JSON.stringify(PATCH)});`, PATCH],
])("a patch keeps its text %#", (src, patch) => {
	expect(soleTool("exec", src)).toEqual({ tool: "apply_patch", input: patch });
	expect(pieces("exec", src).map((p) => p.path)).toEqual(["a.ts"]);
	expect(describeCall("exec", src).kind).toBe("patch");
});

test("two edits of one file count as one file", () => {
	const src =
		'await tools.edit({path:"a.ts",old:"1",new:"2"});await tools.edit({path:"a.ts",old:"3",new:"4"})';
	const line = describeCall("exec", src);
	expect(line.target?.text).toBe("a.ts");
	expect(line.facts).toEqual([]);
});

test("other tools keep their name and literal input", () => {
	const src =
		'text(await tools.mcp__pulsar__send({to:"agent:x", n: -1_000, ok:true, list:["a",{b:null}], /* c */ "q-r":`t`,}));';
	const step = {
		tool: "mcp__pulsar__send",
		input: {
			to: "agent:x",
			n: -1000,
			ok: true,
			list: ["a", { b: null }],
			"q-r": "t",
		},
	};
	expect(execCalls(src)).toEqual([step]);
	expect(soleTool("exec", src)).toEqual(step);
	expect(soleTool("mcp__node__js", { code: src })).toEqual(step);
	expect(
		soleTool("eval", { language: "js", code: 'await tool.read({path:"a"})' }),
	).toEqual({
		tool: "read",
		input: { path: "a" },
	});
	expect(commandRun("eval", { language: "py", code: src })).toBeNull();
	expect(
		describeCall("exec", 'await tools.write_stdin({session_id:7,chars:""})'),
	).toMatchObject({ verb: "Waited for", target: { text: "7" } });
});

test("computed values are shown as source, and never as a whole call", () => {
	const src =
		// biome-ignore lint/suspicious/noTemplateCurlyInString: intentional JS source literal under test
		"for (const id of ids) text(await tools.write_stdin({session_id: id, chars: `a${f(`}`)}b`, n: x ? 1 : 2}))";
	expect(execCalls(src)).toEqual([
		{
			tool: "write_stdin",
			// biome-ignore lint/suspicious/noTemplateCurlyInString: intentional expected literal string
			input: { session_id: "${id}", chars: "a${f(`}`)}b", n: "${x ? 1 : 2}" },
			computed: true,
		},
	]);
	expect(soleTool("exec", src)).toBeNull();
	expect(
		// biome-ignore lint/suspicious/noTemplateCurlyInString: intentional JS source literal under test
		execCalls("await eval(load('go'))(`cd ${load('tmp')}; ls`, 90)"),
		// biome-ignore lint/suspicious/noTemplateCurlyInString: intentional expected literal string
	).toEqual([{ cmd: "cd ${load('tmp')}; ls" }]);
	const twice = 'if (a) await tools.view_image({path:"a.png"})';
	expect(execCalls(twice)).toHaveLength(1);
	expect(soleTool("exec", twice)).toBeNull();
});

test.each([
	'eval(load("reply"))("id", "message")',
	'eval(load("tap"))(144, 82)',
	'eval(load("shot"))()',
	'eval(load("images"))(["a.png", "b.png"])',
	'eval(load("note"))({ 8: [["a", "b"]] })',
	'eval(load("edit"))({ "a.ts": [["a", f()]] })',
	'eval(load("edit"))({ "a.ts": [["a"]] })',
	'eval(load("reply"))("I will do it", 5)',
	'eval(load("shot"))("home")',
	"eval(load('run'))(build(file))",
	"tools.apply_patch(patch)",
	'store("x", `await tools.apply_patch("*** Begin Patch")`)',
	"tools.send({ __proto__: { a: 1 } })",
	`tools.send(${"[".repeat(50)}${"]".repeat(50)})`,
])("%s stays a script", (src) => {
	expect(commandRun("exec", src)).toBeNull();
	expect(describeCall("exec", src).verb).toBe("Ran script");
	expect(pieces("exec", src)).toEqual([]);
});
