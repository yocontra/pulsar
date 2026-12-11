import { parseClaude } from "../../src/harnesses/claude-transcript.ts";
import { parseCodex } from "../../src/harnesses/codex-transcript.ts";
import { parsePi } from "../../src/harnesses/pi-transcript.ts";
import { newParseState } from "../../src/transcripts/types.ts";
import type { TranscriptEvent } from "../src/api/types.ts";
import { SAMPLE_PDF } from "./images.ts";
import { parseJsonLines, pulsarGallery } from "./pulsar-blocks.ts";

const CWD = "/work/demo";
const T0 = Date.UTC(2026, 10, 17, 9, 0, 0);
const PNG =
	"iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR4nGNgYGD4DwABBAEAwS2OUAAAAABJRU5ErkJggg==";
let clock = T0;
const at = () => {
	clock += 4000;
	return new Date(clock).toISOString();
};
const lines = (records: object[]) =>
	records.map((r) => JSON.stringify(r)).join("\n");
const imgBlock = () => ({
	type: "image",
	source: { type: "base64", media_type: "image/png", data: PNG },
});

export function claudeLog(): string {
	const out: object[] = [];
	let n = 0;
	const user = (content: unknown, extra: object = {}) =>
		out.push({
			type: "user",
			uuid: `cu${++n}`,
			timestamp: at(),
			message: { role: "user", content },
			...extra,
		});
	const asst = (content: object[], extra: object = {}) =>
		out.push({
			type: "assistant",
			uuid: `ca${++n}`,
			timestamp: at(),
			...extra,
			message: {
				id: `msg_${n}`,
				role: "assistant",
				model: "claude-demo-1",
				content,
			},
		});
	const tool = (
		name: string,
		input: unknown,
		result: unknown,
		opts: { isError?: boolean; toolUseResult?: object; cwd?: string } = {},
	) => {
		const id = `toolu_${++n}`;
		asst(
			[{ type: "tool_use", id, name, input }],
			opts.cwd ? { cwd: opts.cwd } : {},
		);
		user(
			[
				{
					type: "tool_result",
					tool_use_id: id,
					content: result,
					...(opts.isError !== undefined ? { is_error: opts.isError } : {}),
				},
			],
			opts.toolUseResult ? { toolUseResult: opts.toolUseResult } : {},
		);
	};
	const sealed = `gAAAA${"A".repeat(93)}==`;
	const code100 = `\`\`\`typescript\nconst clock = 42;\n//${"x".repeat(100)}\n\`\`\``;
	const pushBatch = (raw: string) => {
		for (const [k, a, b] of parseJsonLines<[string, unknown, unknown?]>(raw)) {
			if (k === "user") user(a, (b as object) ?? {});
			else if (k === "sys")
				out.push({
					type: "system",
					subtype: a,
					uuid: `cs${++n}`,
					timestamp: at(),
					content: b,
				});
			else
				out.push({
					type: "attachment",
					uuid: `cq${++n}`,
					timestamp: at(),
					attachment: a,
				});
		}
	};

	user("Fix the flaky refresh test and tidy the auth module.", {
		origin: { kind: "human" },
	});
	user([imgBlock(), { type: "text", text: "Here is the failing run." }]);
	for (const c of parseJsonLines<string>(
		String.raw`"<command-message>review</command-message>\n<command-name>/review</command-name>\n<command-args>auth module</command-args>"
"<local-command-stdout>Review started for 3 files.</local-command-stdout>"
"<bash-input>git status --short</bash-input>"
"<bash-stdout> M src/auth/session.ts\n?? notes.txt</bash-stdout><bash-stderr></bash-stderr>"`,
	))
		user(c);
	for (const c of [
		{
			type: "thinking",
			thinking: `The test uses a real clock; fake timers will make it stable.\n\n${code100}`,
			signature: "sig",
		},
		{ type: "thinking", thinking: "", signature: "sig-hidden" },
		{
			type: "text",
			text: `I'll start with the session module.\n\n- read it\n- fix the race\n- run the tests\n\n${code100}`,
		},
	])
		asst([c]);

	const claudeTools = parseJsonLines<[string, unknown, unknown, object?]>(
		String.raw`["Read",{"file_path":"${CWD}/src/auth/session.ts","offset":1,"limit":6},"<system-reminder>Demo reminder.</system-reminder>\n     1\texport async function getSession() {\n     2\t  if (token.expired) refresh();\n     3\t  return token;\n     4\t}\n"]
["Edit",{"file_path":"${CWD}/src/auth/session.ts","old_string":"  if (token.expired) refresh();","new_string":"  if (token.expired) {\n    await lock.run(() => refresh());\n  }"},"The file has been updated."]
["MultiEdit",{"file_path":"${CWD}/src/auth/token.ts","edits":[{"old_string":"let retries = 3;","new_string":"const RETRIES = 3;"},{"old_string":"retries--;","new_string":"attempt++;"}]},"Applied 2 edits."]
["Write",{"file_path":"${CWD}/src/auth/lock.ts","content":"export class Lock {\n  #tail = Promise.resolve();\n  run<T>(fn: () => Promise<T>) {\n    const next = this.#tail.then(fn);\n    this.#tail = next.then(() => {}, () => {});\n    return next;\n  }\n}\n"},"File created successfully."]
["NotebookEdit",{"notebook_path":"${CWD}/notebooks/latency.ipynb","cell_id":"c2","cell_type":"code","edit_mode":"replace","new_source":"import pandas as pd\ndf = pd.read_csv('latency.csv')\ndf.describe()"},"Updated cell c2."]
["Bash",{"command":"bun test auth --colors","description":"Run the auth tests"},"\u001b[32m\u2713\u001b[0m refresh runs once \u001b[2m(3 ms)\u001b[0m\n\u001b[32m\u2713\u001b[0m second caller reuses the token\n\n\u001b[1m 2 pass\u001b[0m\n\u001b[31m 0 fail\u001b[0m",{"isError":false}]
["Bash",{"command":"bun test --bail"},"\u2717 middleware > refreshes an expired token\n  expected 200, received 401\n\nExit code 1",{"isError":true}]
["Bash",{"command":"bun run e2e","timeout":120000},"Command timed out after 2m 0.0s",{"isError":true,"toolUseResult":{"stdout":"","stderr":"","interrupted":false,"timedOutAfterMs":120000}}]
["Bash",{"command":"bun run dev","run_in_background":true},"Command running in background with ID: bg_7",{"toolUseResult":{"backgroundTaskId":"bg_7","stdout":"","stderr":""}}]
["BashOutput",{"bash_id":"bg_7"},"ready on http://localhost:3000"]
["KillShell",{"shell_id":"bg_7"},"Shell bg_7 killed."]
["Grep",{"pattern":"refresh\\(","path":"src","output_mode":"content","-n":true},"src/middleware.ts:14:  if (expired) refresh()\nsrc/api.ts:88:  await refresh()\nsrc/auth/token.ts:40:export async function refresh() {"]
["Glob",{"pattern":"src/**/*.test.ts"},"src/auth/session.test.ts\nsrc/auth/token.test.ts\nsrc/api.test.ts"]
["LS",{"path":"${CWD}/src/auth"},"- src/auth/\n  - lock.ts\n  - session.ts\n  - token.ts"]
["WebFetch",{"url":"https://example.com/docs/locks","prompt":"How should a mutex wrap async refresh?"},"## Async locks\n\nChain each call on the previous promise so only **one** refresh runs at a time."]
["WebSearch",{"query":"promise mutex refresh token race"},"Web search results for query: \"promise mutex refresh token race\"\n\nLinks: [{\"title\":\"Avoiding token refresh races\",\"url\":\"https://example.com/blog/refresh-races\"},{\"title\":\"# Async mutex patterns\",\"url\":\"https://docs.example.org/async/mutex\"},{\"title\":\"Single-flight requests\",\"url\":\"https://example.net/single-flight\"}]\n\nA mutex or single-flight promise avoids concurrent refreshes."]
["TodoWrite",{"todos":[{"content":"Put refresh() behind a lock","status":"completed","activeForm":"Locking"},{"content":"Regression test for concurrent refreshes","status":"completed","activeForm":"Testing"},{"content":"Update the middleware caller","status":"in_progress","activeForm":"Updating"},{"content":"Push and update the PR","status":"pending","activeForm":"Pushing"}]},"Todos have been modified successfully."]
["AskUserQuestion",{"questions":[{"question":"Which approach should the fix use?","header":"Approach","multiSelect":false,"options":[{"label":"A lock","description":"Serialize refreshes with a mutex."},{"label":"Single flight","description":"Share one in-flight promise."}]}]},"User has answered your questions: \"Which approach should the fix use?\"=\"Single flight\". You can now continue.",{"toolUseResult":{"answers":{"Which approach should the fix use?":"Single flight"}}}]
["ExitPlanMode",{"plan":"## Plan\n\n1. Add a single-flight helper\n2. Use it in \`getSession()\`\n3. Add a regression test","planFilePath":"${CWD}/.claude/plans/refresh.md"},"User has approved your plan. You can now start coding."]
["Skill",{"skill":"review"},"Launching skill: review"]
["Agent",{"description":"Find other refresh callers","prompt":"List every caller of refresh().","subagent_type":"Explore"},"Found 3 callers:\n\n- \`src/middleware.ts:14\`\n- \`src/api.ts:88\`\n- \`src/auth/token.ts:40\`"]
["SendMessage",{"to":"reviewer","message":"The refresh fix is ready for review on **fix/refresh**.","summary":"Fix ready"},"{\"success\":true,\"message\":\"Message sent\"}"]
["spawn_agent",{"task_name":"runtime_debt","message":"${sealed}"},"{\"agent_id\":\"worker\"}"]
["followup_task",{"target":"runtime_debt","message":"UmV2aWV3IGlzIHJlYWR5Lg=="},""]
["send_message",{"target":"inventory","message":"${sealed}"},""]
["send_message",{"target":"reviewer","message":"UmV2aWV3IGlzIHJlYWR5Lg=="},""]
["ToolSearch",{"query":"select:WebSearch,WebFetch","max_results":2},[{"type":"tool_reference","tool_name":"WebSearch"},{"type":"tool_reference","tool_name":"WebFetch"}]]
["mcp__tracker__create_issue",{"title":"Refresh race in session.ts","team":"AUTH","labels":["bug","auth"],"priority":2},"{\"id\":\"AUTH-142\",\"url\":\"https://tracker.example.com/AUTH-142\",\"state\":{\"name\":\"Todo\",\"type\":\"unstarted\"},\"labels\":[\"bug\",\"auth\"],\"assignee\":null}"]
["Bash",{"command":"git push --force"},"The user doesn't want to proceed with this tool use. The tool use was rejected (eg. if it was a file edit, the new_string was NOT written to the file).",{"isError":true}]
["Bash",{"command":"bun run bench"},"[Request interrupted by user for tool use]",{"isError":true,"toolUseResult":{"interrupted":true,"stdout":"","stderr":""}}]
["Edit",{"file_path":"${CWD}/src/missing.ts","old_string":"a","new_string":"b"},"<tool_use_error>File does not exist.</tool_use_error>",{"isError":true}]
["FrobnicateWidget",{"widget":{"id":7,"size":"large","tags":["x","y"]},"dryRun":true,"notes":null},"{\"ok\":true,\"changed\":[\"size\"],\"previous\":{\"size\":\"small\"}}"]`,
	);
	tool(claudeTools[0]![0], claudeTools[0]![1], claudeTools[0]![2]);
	tool("Read", { file_path: `${CWD}/docs/refresh-flow.pdf` }, [
		{ type: "text", text: "PDF file read: docs/refresh-flow.pdf" },
		{
			type: "document",
			source: {
				type: "base64",
				media_type: "application/pdf",
				data: Buffer.from(SAMPLE_PDF).toString("base64"),
			},
		},
	]);
	for (const row of claudeTools.slice(1, 27)) tool(...row);
	tool("mcp__browser__screenshot", { url: "http://localhost:3000/login" }, [
		{ type: "text", text: "Captured the login page." },
		imgBlock(),
	]);
	for (const row of claudeTools.slice(27, 31)) tool(...row);
	tool(
		"Bash",
		{ command: "cat build.log" },
		Array.from(
			{ length: 160 },
			(_, i) =>
				`[${String(i + 1).padStart(3, "0")}] compiled module ${i + 1} of 160`,
		).join("\n"),
	);
	tool(
		"Bash",
		{ command: "cat dist/bundle.min.js | head -c 900" },
		`!function(){${"var a=1,b=2;".repeat(80)}}();`,
	);
	tool(...claudeTools[31]!);
	asst([
		{ type: "server_tool_use", id: "srvtoolu_1", name: "advisor", input: {} },
	]);
	asst([
		{
			type: "advisor_tool_result",
			tool_use_id: "srvtoolu_1",
			content: { type: "advisor_redacted_result", encrypted_content: "x" },
		},
	]);
	for (const [cmd, desc, res, opts] of parseJsonLines<
		[string, string, string, { cwd?: string }?]
	>(
		String.raw`["bun run build && \\\n  ls dist | head -3","Build the web app","built in 1.2 s\nassets\nindex.html\nsw.js",{"cwd":"${CWD}/web"}]
["cd packages/net && bun install --frozen-lockfile && bun run build; bun test --coverage","Build and test the net package","4 pass\n0 fail"]`,
	))
		tool("Bash", { command: cmd, description: desc }, res, opts);

	pushBatch(
		String.raw`["user","[Request interrupted by user]"]
["user","<task-notification>\n<task-id>bg_7</task-id>\n<status>completed</status>\n<summary>Background command \"bun run dev\" completed (exit code 0)</summary>\n</task-notification>",{"origin":{"kind":"task-notification"}}]
["user","",{"origin":{"kind":"peer","name":"codex@demo","body":"Heads up: I'm rebasing \`main\` in five minutes."}}]
["sys","compact_boundary","Conversation compacted"]
["attach",{"type":"queued_command","prompt":"Also check this trace:\n\n<pasted_content id=\"p1\">\nTypeError: token is null\n    at refresh (token.ts:41)\n</pasted_content id=\"p1\">","origin":{"kind":"human"},"commandMode":"prompt"}]
["attach",{"type":"queued_command","prompt":"Another Claude session sent a message:\n<teammate-message from-name=\"lead\">\nPlease keep the PR small.\n</teammate-message>","origin":{"kind":"peer","name":"lead"},"commandMode":"prompt"}]
["attach",{"type":"queued_command","prompt":"<task-notification>\n<summary>Agent \"Find other refresh callers\" finished</summary>\n</task-notification>","origin":{"kind":"task-notification"},"commandMode":"task-notification"}]`,
	);
	const tm = (attrs: string, body: string) =>
		`<teammate-message ${attrs}>\n${body}\n</teammate-message>`;
	const idle = (from: string, ts: string, extra: object = {}) =>
		JSON.stringify({
			type: "idle_notification",
			from,
			timestamp: ts,
			idleReason: "available",
			...extra,
		});
	const parserResult =
		"I opened the four fixes against `develop`.\n\n| Defect | PR |\n|---|---|\n| 1, token refresh | https://example.com/pr/101 |\n| 2, retry loop | https://example.com/pr/102 |\n| 3, cache key | https://example.com/pr/103 |\n| 4, log noise | https://example.com/pr/104 |\n\nAll four pass `bun test`. Two notes:\n\n- PR 102 changes the retry ceiling from 5 to 3.\n- PR 104 drops one debug line that nobody reads.\n\nNext I would look at the flaky timer test.";
	const teamGroups = [
		[
			[
				'teammate_id="parser" color="blue" summary="Four fixes ready for review"',
				idle("parser", "2026-11-17T09:20:00.000Z", { result: parserResult }),
			],
			[
				'teammate_id="docs" color="green" summary="README section drafted"',
				"I drafted the **Setup** section. See `docs/setup.md`.",
			],
		],
		[
			[
				'teammate_id="docs" color="green"',
				idle("docs", "2026-11-17T09:21:00.000Z"),
			],
		],
		[
			[
				'teammate_id="tester" color="red" summary="Could not start the browser"',
				idle("tester", "2026-11-17T09:22:00.000Z", {
					idleReason: "failed",
					failureReason: "Chromium did not start: `ENOENT`.",
				}),
			],
		],
		[
			[
				'teammate_id="planner" color="purple" summary="Plan: split the parser"',
				JSON.stringify({
					type: "plan_approval_request",
					from: "planner",
					request_id: "plan-1",
					plan: "1. Move tag parsing to `team.ts`.\n2. Add one event per message.",
				}),
			],
		],
	] as const;
	for (const group of teamGroups)
		user(
			`Another Claude session sent a message:\n${group.map(([a, b]) => tm(a, b)).join("\n\n")}\n\nThis came from another Claude session \u2014 not typed by your user.`,
		);
	user(
		tm(
			'teammate_id="team-lead" color="orange" summary="Take the parser task"',
			"Please take the parser task. Keep the diff small.",
		),
	);
	pushBatch(
		String.raw`["user","<task-notification>\n<task-id>a1b2</task-id>\n<status>completed</status>\n<summary>Agent \"Survey the callers\" completed</summary>\n<result>Found **3** callers:\n\n- \`auth.ts\`\n- \`session.ts\`\n- \`cli.ts\`</result>\n</task-notification>",{"origin":{"kind":"task-notification"}}]
["attach",{"type":"hook_system_message","content":"PreToolUse hook: formatted 2 files","hookName":"fmt"}]
["attach",{"type":"environment","content":"context only, never shown"}]
["sys","local_command","<local-command-stdout>Context: 41% used</local-command-stdout>"]
["sys","informational","Model switched to claude-demo-2"]`,
	);
	tool(
		"mcp__tracker__list_issues",
		{ team: "AUTH" },
		JSON.stringify(
			Array.from({ length: 120 }, (_, i) => ({
				id: `AUTH-${100 + i}`,
				title: `Synthetic issue ${i}`,
				state: "Todo",
			})),
		),
	);
	user([
		{
			type: "tool_result",
			tool_use_id: "toolu_older",
			content: "42 files checked, no problems.",
		},
	]);
	asst([
		{
			type: "text",
			text: `Done. The refresh path now runs once:\n\n\`\`\`ts\nexport async function getSession() {\n  if (token.expired) await refreshOnce();\n  return token;\n}\n\`\`\`\n\n| case | before | after |\n| --- | --- | --- |\n| 2 requests | 2 refreshes | 1 refresh |\n\nSee [refresh.ts](src/auth/refresh.ts), the [QA report](${CWD}/out/qa/report.html), the [run log](/tmp/demo-run.log) and the [docs](https://example.com/docs).`,
		},
	]);
	return lines(out);
}

export function codexLog(): string {
	const out: object[] = [];
	let n = 0;
	const item = (payload: object) =>
		out.push({ timestamp: at(), type: "response_item", payload });
	const call = (
		type: string,
		name: string,
		input: unknown,
		output: unknown,
	) => {
		const callId = `call_${++n}`;
		item(
			type === "custom_tool_call"
				? { type, name, call_id: callId, input }
				: { type, name, call_id: callId, arguments: JSON.stringify(input) },
		);
		item({
			type:
				type === "custom_tool_call"
					? "custom_tool_call_output"
					: "function_call_output",
			call_id: callId,
			output,
		});
	};
	const chunk = (id: string, sec: number, output: string) => ({
		type: "input_text",
		text: JSON.stringify({
			chunk_id: id,
			wall_time_seconds: sec,
			exit_code: 0,
			output,
			original_token_count: 4,
		}),
	});
	const txt = (role: "user" | "assistant", text: string) =>
		item({
			type: "message",
			role,
			content: [{ type: role === "user" ? "input_text" : "output_text", text }],
		});

	out.push({
		timestamp: at(),
		type: "turn_context",
		payload: { model: "gpt-demo" },
	});
	txt("user", "Port the retry helper and update the plan.");
	item({
		type: "reasoning",
		id: `rs_${++n}`,
		summary: [
			{
				type: "summary_text",
				text: "**Plan the port**\n\nMove the helper, then update callers.",
			},
		],
	});
	item({
		type: "reasoning",
		id: `rs_${++n}`,
		summary: [],
		encrypted_content: "x",
	});
	for (const r of parseJsonLines<[string, string, unknown, unknown]>(
		String.raw`["function_call","update_plan",{"explanation":"Port first, then callers.","plan":[{"step":"Move retry helper to src/net","status":"completed"},{"step":"Update callers","status":"in_progress"},{"step":"Run the suite","status":"pending"}]},"Plan updated"]
["function_call","exec_command",{"cmd":"rg -n retry src","workdir":"${CWD}"},"{\"output\":\"src/net/retry.ts:3:export function retry()\\nsrc/api.ts:9:  retry(fetch)\",\"metadata\":{\"exit_code\":0}}"]
["custom_tool_call","apply_patch","*** Begin Patch\n*** Update File: src/net/retry.ts\n@@\n-export function retry(fn) {\n+export function retry<T>(fn: () => Promise<T>, tries = 3) {\n   return fn();\n }\n*** Add File: src/net/index.ts\n+export * from \"./retry\";\n*** Delete File: src/util/retry.js\n*** End Patch","{\"output\":\"Success. Updated the following files:\\nM src/net/retry.ts\\nA src/net/index.ts\\nD src/util/retry.js\",\"metadata\":{\"exit_code\":0}}"]
["function_call","view_image",{"path":"${CWD}/docs/flow.png"},[{"type":"input_image","image_url":"data:image/png;base64,${PNG}"}]]`,
	))
		call(...r);
	const shellId = `call_${++n}`;
	const D = "$";
	for (const [kind, a, b] of parseJsonLines<[string, unknown, unknown?]>(
		String.raw`["item",{"type":"web_search_call","id":"ws_${++n}","status":"completed","action":{"type":"search","query":"typescript generic retry helper"}}]
["item",{"type":"local_shell_call","call_id":"${shellId}","status":"completed","action":{"type":"exec","command":["bash","-lc","bun test net"]}}]
["item",{"type":"function_call_output","call_id":"${shellId}","output":"{\"output\":\"3 pass\\n0 fail\",\"metadata\":{\"exit_code\":0}}"}]
["exec","const r = await tools.exec_command({cmd: \"git diff --stat\", yield_time_ms: 1000});\ntext(r.output);",[{"type":"input_text","text":"Script completed\nWall time 0.4 seconds\nOutput:\n"},{"type":"input_text","text":" src/net/retry.ts | 4 ++--\n 1 file changed"}]]
["exec",${JSON.stringify(`const repo = "/work/demo";\nconst a = await tools.exec_command({cmd: "bun test net --reporter=dots", workdir: \`${D}{repo}/packages/net\`});\nconst b = await tools.exec_command({cmd: \`git -C ${D}{repo} status --short\`});\nfor (const f of ["a.ts", "b.ts"]) await tools.exec_command({cmd: \`wc -l ${D}{f}\`, workdir: repo});\ntext(JSON.stringify(a));\ntext(JSON.stringify(b));`)},[{"type":"input_text","text":"Script completed\nWall time 2.1 seconds\nOutput:\n"},${JSON.stringify(chunk("c1", 1.8, "....\n4 pass\n"))},${JSON.stringify(chunk("c2", 0.1, " M src/net/retry.ts\n"))}]]
["fn","spawn_agent",[{"message":"Review the retry port for edge cases.","agent_type":"reviewer"},"{\"agent_id\":\"ag_1\",\"status\":\"running\"}"]]
["txt","assistant","Ported. Callers now import from \`src/net\`."]
["raw","event_msg",{"type":"turn_aborted","reason":"interrupted"}]
["txt","user","[pulsar] Message from claude@demo (claude, project:demo) \u00b7 id m_1\n\nCan you also bump the version?"]
["raw","compacted",{"message":""}]`,
	)) {
		if (kind === "item") item(a as object);
		else if (kind === "exec") call("custom_tool_call", "exec", a, b);
		else if (kind === "fn")
			call(
				"function_call",
				a as string,
				(b as unknown[])[0],
				(b as unknown[])[1],
			);
		else if (kind === "txt") txt(a as "user" | "assistant", b as string);
		else out.push({ timestamp: at(), type: a, payload: b });
	}
	return lines(out);
}

export function ompLog(): string {
	const out: object[] = [];
	let n = 0;
	const msg = (message: object) =>
		out.push({ type: "message", id: `o${++n}`, timestamp: at(), message });
	const pngImg = { type: "image", mimeType: "image/png", data: PNG };
	const webpImg = {
		type: "image",
		mimeType: "image/webp",
		data: `blob:sha256:${"a1".repeat(32)}`,
	};
	msg({
		role: "user",
		content: [{ type: "text", text: "Profile the parser and plan the fix." }],
	});
	msg({
		role: "assistant",
		model: "omp-demo",
		content: [{ type: "thinking", thinking: "Measure first, then decide." }],
	});
	const rows = parseJsonLines<
		[string, object, string, boolean?, ("png" | "webp")?, object?]
	>(
		String.raw`["bash",{"command":"hyperfine 'bun parse.ts'","i":"Benchmark the parser"},"Time (mean \u00b1 \u03c3): 412.3 ms \u00b1 8.1 ms\nRange: 401.0 ms \u2026 430.2 ms"]
["read",{"path":"${CWD}/src/parse.ts:12-14","i":"Read the parser"},"export function parse(s: string) {\n  return JSON.parse(s);\n}"]
["edit",{"path":"${CWD}/src/parse.ts","old_string":"return JSON.parse(s);","new_string":"return fastParse(s);","i":"Use the fast parser"},"Edited src/parse.ts"]
["write",{"path":"${CWD}/src/fast.ts","content":"export const fastParse = (s: string) => JSON.parse(s);\n","i":"Add the fast parser"},"Wrote src/fast.ts"]
["read",{"path":"xd://mcp__issue_desk_label_issue","i":"Read the tool docs"},"# mcp__issue_desk_label_issue\nAdd a label to an issue."]
["write",{"path":"xd://mcp__issue_desk_label_issue","content":"{\"issue\":\"PARSE-7\",\"label\":\"perf\",\"notify\":false}","i":"Label the parser issue"},"{\"issue\":\"PARSE-7\",\"labels\":[\"perf\"]}",false,null,{"xdev":{"tool":"mcp__issue_desk_label_issue","mode":"execute","tier":"write","args":{"issue":"PARSE-7","label":"perf","notify":false},"inner":{"serverName":"issue-desk","mcpToolName":"label_issue","provider":"mcp"}}}]
["eval",{"language":"python","title":"Plot latency","code":"import statistics\nprint(statistics.mean([412, 405, 430]))"},"415.6666666666667",false,"png"]
["read",{"path":"${CWD}/shots/latency.webp","i":"Look at the latency chart"},"Read image file [image/webp]",false,"webp"]
["grep",{"pattern":"JSON.parse","path":"${CWD}/src","i":"Find other parse calls"},"# ${CWD}/src/\n## parse.ts\n 12|export function parse(s: string) {\n*13|  return JSON.parse(s);\n...\n## config/\n### load.ts\n*8|  return JSON.parse(raw);",false,null,{"matchCount":2,"fileCount":2}]
["glob",{"path":"${CWD}/src/**/*.ts","i":"List sources"},"# ${CWD}/src/\nparse.ts\nfast.ts\n## config/\nload.ts",false,null,{"fileCount":3}]
["bash",{"command":"bun bench --watch","async":true,"i":"Watch the benchmark"},"Started background job bg_2."]
["write",{"path":"proc://bg_2","content":"q\n","i":"Stop the watcher"},"Sent 2 bytes to bg_2."]
["read",{"path":"proc://bg_2","i":"Check the benchmark output"},"bench parse  412 ms\nbench fast   171 ms"]
["read",{"path":"https://docs.example.org/json","i":"Read the JSON docs"},"# JSON\nParse text into a value."]
["web_fetch",{"url":"https://bench.example.org/parse","i":"Fetch published numbers"},"Fetch failed: 503",true]
["todo",{"op":"done","task":"Benchmark parse","i":"Mark the benchmark done"},"Todo list (3):\n  - Benchmark parse [done]"]
["todo",{"op":"set","list":[{"phase":"Measure","items":["Benchmark parse","Profile hot path"]},{"phase":"Fix","items":["Swap in fastParse"]}],"i":"Plan"},"Todo list (3):\n  - Benchmark parse [done]"]
["task",{"context":"Parser speed work","tasks":[{"name":"BenchConfig","task":"Benchmark config parsing","agent":"explore"},{"name":"BenchCli","task":"Benchmark CLI parsing"}],"i":"Benchmark the other parsers"},"Started 2 background tasks.\n- \`BenchConfig\`\n- \`BenchCli\`"]
["ask",{"html":"<p>Ship the <b>fast</b> parser now?</p><img src=x onerror=alert(1)>","i":"Ship the fast parser now?"},"User response:\n{\n  \"choice\": \"ship_now\"\n}"]
["web_search",{"query":"fast json parse bun","max_results":5,"i":"Look for faster parsers"},"No results: search provider unavailable",true]
["goal",{"op":"complete"},"Goal complete: parser is 2.4\u00d7 faster."]
["wait",{"i":"Wait for the benchmarks"},"## Completed (2)\n\n### BenchConfig \u2014 done\n### BenchCli \u2014 done"]`,
	);
	for (const [name, args, result, isError = false, imgKind, details] of rows) {
		const id = `tc_${++n}`;
		msg({
			role: "assistant",
			model: "omp-demo",
			content: [{ type: "toolCall", id, name, arguments: args }],
		});
		const extra =
			imgKind === "png" ? [pngImg] : imgKind === "webp" ? [webpImg] : [];
		msg({
			role: "toolResult",
			toolCallId: id,
			toolName: name,
			isError,
			...(details ? { details } : {}),
			content: [{ type: "text", text: result }, ...extra],
		});
	}
	out.push(
		...parseJsonLines<object>(
			String.raw`{"type":"custom_message","id":"o${++n}","timestamp":"${at()}","customType":"async-result","content":"<system-notice>\nBackground job bg_2 (python - <<'PY'\\nprint(1)\\nPY) has completed.\nResume your work using the result below.\nbench <test> passed\n</system-notice>","details":{"jobs":[]}}
{"type":"custom_message","id":"o${++n}","timestamp":"${at()}","customType":"irc:incoming","content":"<irc>message</irc>","details":{"from":"reviewer@demo","message":"Benchmarks look good, ship it."}}
{"type":"compaction","id":"o${++n}","timestamp":"${at()}","shortSummary":"Compacted 40 turns","summary":"\u2026"}`,
		),
	);
	msg({
		role: "assistant",
		model: "omp-demo",
		content: [
			{
				type: "text",
				text: "The fast parser is **2.4\u00d7 faster**. Shipping it.",
			},
		],
	});
	return lines(out);
}

export function galleryEvents(
	imageUrl: (imageId: string) => string = () => "",
): TranscriptEvent[] {
	clock = T0;
	const parse = (
		prefix: string,
		text: string,
		fn: typeof parseClaude,
	): TranscriptEvent[] => {
		const mapRef = <T extends { id: string }>(items?: T[]) =>
			items?.map((x) => ({
				...x,
				id: `${prefix}:${x.id}`,
				url: imageUrl(`${prefix}:${x.id}`),
			}));
		return fn(text, newParseState({ atStart: false, cwd: CWD })).map((e) => ({
			...e,
			id: `${prefix}:${e.id}`,
			...(e.images ? { images: mapRef(e.images) } : {}),
			...(e.documents ? { documents: mapRef(e.documents) } : {}),
		}));
	};
	const merged = (events: TranscriptEvent[]) => [
		...new Map(events.map((e) => [e.id, e])).values(),
	];
	const sec = (id: string, text: string): TranscriptEvent => ({
		id,
		ts: 0,
		role: "system",
		kind: "system",
		text,
	});
	return [
		sec("g:claude", "Claude Code"),
		...merged(parse("claude", claudeLog(), parseClaude)),
		sec("g:codex", "Codex"),
		...merged(parse("codex", codexLog(), parseCodex)),
		sec("g:omp", "omp"),
		...merged(parse("omp", ompLog(), parsePi)),
		...pulsarGallery(parse, merged),
	];
}
