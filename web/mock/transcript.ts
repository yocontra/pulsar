import { parsePi } from "../../src/harnesses/pi-transcript.ts";
import { formatPush, type PushMessage } from "../../src/push-frame.ts";
import { newParseState } from "../../src/transcripts/types.ts";
import type { TranscriptEvent } from "../src/api/types.ts";
import { galleryEvents } from "./blocks.ts";
import { BLOCKS, FIX, type MockAgent, OMP_BLOCKS, rng } from "./data.ts";
import { parseJsonLines } from "./pulsar-blocks.ts";

interface Log {
	events: TranscriptEvent[];
	seq: number;
	rand: () => number;
	script: TranscriptEvent[][];
	ts: number;
}
const logs = new Map<string, Log>();
const hash = (s: string) => {
	let h = 2166136261;
	for (let i = 0; i < s.length; i++)
		h = Math.imul(h ^ s.charCodeAt(i), 16777619);
	return h >>> 0;
};
const FILES =
	"src/auth/session.ts|src/auth/token.ts|src/billing/invoice.ts|src/router.ts|src/cache/lru.ts|test/auth.test.ts|README.md".split(
		"|",
	);
const SAYS = JSON.parse(
	`["I'll read the session module first.","The refresh path runs twice when two requests see an expired token at once. I'll put it behind a lock.","Tests pass. Here's what changed:\\n\\n- \`refresh()\` now runs inside \`lock.run()\`\\n- added a regression test for **concurrent** refreshes\\n- removed the stale \`retry\` flag\\n\\n| file | change |\\n| --- | --- |\\n| \`session.ts\` | +12 -3 |\\n| \`auth.test.ts\` | +41 |","Let me check who else calls \`refresh()\` before I change its signature.","Found 4 callers. Only \`middleware.ts\` depends on the old return value; updating it too.","CI is green on my branch. I'll push and update the PR description of #1402 (\`gh pr edit #1402\`).","That flake is a timing issue in the test, not the code: it uses a real clock. Switching it to fake timers."]`,
) as string[];
const ev = (
	log: Log,
	agent: MockAgent,
	e: Omit<TranscriptEvent, "id" | "ts">,
): TranscriptEvent => {
	log.ts += 1000 + Math.floor(log.rand() * 20000);
	return { id: `${agent.id}#${++log.seq}`, ts: log.ts, ...e };
};

function turn(log: Log, agent: MockAgent, live = false): TranscriptEvent[][] {
	const r = log.rand;
	const file = FILES[Math.floor(r() * FILES.length)]!;
	const steps: TranscriptEvent[][] = [];
	const add = (e: Omit<TranscriptEvent, "id" | "ts">) =>
		steps.push([ev(log, agent, e)]);
	const cid = () => `call_${Math.floor(r() * 1e9).toString(36)}`;
	const tool = (
		name: string,
		input: Record<string, unknown>,
		summary: string,
		text: string,
		extra: Partial<TranscriptEvent["tool"]> = {},
		sidechain?: string,
	) => {
		const callId = cid();
		add({
			role: "assistant",
			kind: "tool_call",
			text: "",
			tool: { name, callId, input },
			sidechain,
		});
		add({
			role: "tool",
			kind: "tool_result",
			text,
			tool: { name, callId, summary, ...extra },
			sidechain,
		});
	};
	if (!live || r() < 0.3)
		add({
			role: "user",
			kind: "text",
			text:
				r() < 0.5
					? "Fix the token refresh race in auth/session.ts"
					: "rebase on main before pushing",
			from: "you via pulsar (studio)",
		});
	const think = r();
	if (think < 0.6)
		add({
			role: "assistant",
			kind: "thinking",
			text:
				think < 0.35
					? "The race: two callers both observe `token.expired` before either refresh finishes. A mutex around refresh would serialize them; the second caller should reuse the first result."
					: "",
			model: agent.model ?? undefined,
		});
	add({
		role: "assistant",
		kind: "text",
		text: SAYS[Math.floor(r() * SAYS.length)]!,
		model: agent.model ?? undefined,
	});
	tool(
		"Read",
		{ file_path: file },
		`${120 + Math.floor(r() * 300)} lines`,
		"export async function getSession() {\n  if (token.expired) refresh()\n  return token\n}\n",
	);
	if (r() < 0.7)
		tool(
			"Edit",
			{
				file_path: file,
				old_string: "  if (token.expired) refresh()\n  return token",
				new_string:
					"  if (token.expired) {\n    await lock.run(() => refresh())\n  }\n  return token",
			},
			"+3 -1",
			"The file has been updated.",
		);
	if (r() < 0.25)
		tool(
			"Write",
			{
				file_path: "test/refresh.test.ts",
				content:
					'import { test, expect } from "bun:test";\n\ntest("concurrent refresh runs once", async () => {\n  await Promise.all([getSession(), getSession()]);\n  expect(refreshCalls).toBe(1);\n});\n',
			},
			"+6",
			"File created.",
		);
	const [passed, failed] = [30 + Math.floor(r() * 40), r() < 0.15];
	tool(
		"Bash",
		{ command: "bun test auth", description: "Run auth tests" },
		failed ? "1 failed \u00b7 exit 1" : `${passed} passed \u00b7 3.1s`,
		failed
			? "\u2717 refresh > concurrent refresh runs once\n  expected 1, received 2\n"
			: `${passed} pass\n0 fail\nRan ${passed} tests across 4 files. [3.10s]\n`,
		failed ? { isError: true } : {},
	);
	if (r() < 0.35)
		add({
			role: "peer",
			kind: "peer",
			text: "I'm touching session.ts too, hold refresh() for 10 minutes?",
			from: "codex@apparish \u00b7 m_7a1",
		});
	if (r() < 0.3) {
		const taskId = cid();
		add({
			role: "assistant",
			kind: "tool_call",
			text: "",
			tool: {
				name: "Task",
				callId: taskId,
				input: {
					description: "find callers",
					prompt:
						"Find every caller of refresh() and report how each uses the return value.",
				},
			},
		});
		const n = 3 + Math.floor(r() * 5);
		for (let i = 0; i < n; i++) {
			if (i % 2 === 0)
				tool(
					"Grep",
					{ pattern: "refresh\\(", path: "src" },
					`${2 + Math.floor(r() * 6)} matches`,
					"src/middleware.ts:14: refresh()\nsrc/api.ts:88: await refresh()\n",
					{},
					taskId,
				);
			else
				add({
					role: "assistant",
					kind: "text",
					text: "Checking `middleware.ts`.",
					sidechain: taskId,
				});
		}
		add({
			role: "tool",
			kind: "tool_result",
			text: "4 callers: middleware.ts, api.ts, worker.ts, cli.ts.",
			tool: { name: "Task", callId: taskId, summary: `${n} steps` },
		});
	}
	if (r() < 0.1)
		add({
			role: "system",
			kind: "system",
			text: "Background task finished: lint (0 problems)",
		});
	return steps;
}

function xssHistory(log: Log, agent: MockAgent): TranscriptEvent[] {
	const items = parseJsonLines<Omit<TranscriptEvent, "id" | "ts">>(
		String.raw`{"role":"user","kind":"text","text":"<img src=x onerror=\"window.__xss=10\"> please render me as text","from":"<b onclick=\"window.__xss=11\">you</b>"}
{"role":"assistant","kind":"text","text":"Markdown test: <script>window.__xss=12</script> and <img src=x onerror=\"window.__xss=13\"> and [click me](javascript:window.__xss=14) and [data](data:text/html,<script>alert(1)</script>) and <a href=\"javascript:window.__xss=15\">raw link</a>. **bold** stays bold."}
{"role":"assistant","kind":"thinking","text":"<iframe src=\"javascript:window.__xss=16\"></iframe>"}
{"role":"assistant","kind":"tool_call","text":"","tool":{"name":"Bash","callId":"x1","input":{"command":"echo \"<svg onload=window.__xss=17>\""}}}
{"role":"tool","kind":"tool_result","text":"<svg onload=\"window.__xss=18\"></svg>\n<style>body{display:none}</style>","tool":{"name":"Bash","callId":"x1","summary":"<b>exit 0</b>"}}
{"role":"assistant","kind":"tool_call","text":"","tool":{"name":"Edit","callId":"x2","input":{"file_path":"<img src=x onerror=window.__xss=19>.ts","old_string":"<div>old</div>","new_string":"<div onclick=\"window.__xss=20\">new</div>"}}}
{"role":"tool","kind":"tool_result","text":"ok","tool":{"name":"Edit","callId":"x2","summary":"+1 -1"}}
{"role":"peer","kind":"peer","text":"<script>window.__xss=21</script>peer says hi","from":"<img src=x onerror=\"window.__xss=22\">"}
{"role":"system","kind":"system","text":"<marquee>system</marquee>"}
{"role":"assistant","kind":"text","text":"Docs: [the spec](https://example.com/spec?x=1). Pixels: ![px](https://evil.example/pixel.gif) and <img src=\"https://evil.example/p2.gif\"> and [data link](data:text/html;base64,PHNjcmlwdD5hbGVydCgxKTwvc2NyaXB0Pg==) and <a href=\"vbscript:msgbox(1)\">vb</a> and <form action=\"https://evil.example\"><button>go</button></form>. Files: [compare page](/Users/me/demo/.qa/compare.html), [notes](./docs/notes.md), [a file url](file:///tmp/a%20b.txt) and [a section](#usage)."}`,
	).map((x) => ev(log, agent, x));
	const bad = ev(log, agent, {
		role: "user",
		kind: "text",
		text: "[image]",
		from: "you via pulsar (studio)",
	});
	bad.images = [
		{
			id: `${bad.id}#img9`,
			mediaType: "image/png",
			url: imageUrl(agent.id, `${bad.id}#img9`),
		},
	];
	return [...items, bad];
}

function pushedHistory(log: Log, agent: MockAgent): TranscriptEvent[] {
	const mk = (id: string, body: string): PushMessage => ({
		id,
		threadId: id,
		fromId: "user:ada@example.com",
		fromName: "user",
		to: agent.id,
		body,
		priority: "normal",
		replyTo: null,
		expectReply: false,
		createdAt: 0,
	});
	const app = {
		name: "user",
		harness: "user",
		project: null,
		machine: "studio",
	};
	const texts = [
		formatPush(mk("m_op1", "tighten the refresh lock and add a test"), app, {
			kind: "human",
			name: "Ada Lovelace",
		}),
		formatPush(mk("m_app1", "is the deploy done?"), app, {
			kind: "unverified",
		}),
		formatPush(mk("m_ag1", "rebased main, go ahead"), {
			name: "codex@apparish",
			harness: "codex",
			project: "apparish",
			machine: "studio",
		}),
	];
	return parsePi(
		`${texts
			.map((content, i) => {
				log.ts += 4000;
				return JSON.stringify({
					type: "custom_message",
					customType: "pulsar",
					content,
					display: true,
					details: { id: `push${i}`, from: "user" },
					id: `${agent.id}-push${i}`,
					timestamp: new Date(log.ts).toISOString(),
				});
			})
			.join("\n")}\n`,
		newParseState(),
	);
}

export const imageUrl = (agentId: string, imageId: string) =>
	`/api/v1/agents/${encodeURIComponent(agentId)}/transcript/images/${encodeURIComponent(imageId)}`;
const SHOWCASE_MD = JSON.parse(
	String.raw`"The refresh path races. Here's the flow today:\n\n\`\`\`mermaid\nsequenceDiagram\n  participant A as request A\n  participant S as session.ts\n  participant B as request B\n  A->>S: token.expired?\n  B->>S: token.expired?\n  S-->>A: refresh()\n  S-->>B: refresh() (again)\n\`\`\`\n\nAnd the fixed path:\n\n\`\`\`mermaid\nflowchart LR\n  A[request A] --> L{lock free?}\n  B[request B] --> L\n  L -- yes --> R[refresh once]\n  L -- no --> W[await the same refresh]\n  R --> T((token))\n  W --> T\n\`\`\`\n\nWhere the time goes:\n\n\`\`\`mermaid\npie title refresh time\n  \"network\" : 70\n  \"lock wait\" : 30\n\`\`\`\n\nInline math: the retry count grows as $n^2$; the plan costs $5 and $6 per seat.\n\n\`\`\`mermaid\nmindmap\n  root((refresh))\n    lock\n    retry\n\`\`\`\n\nAnd a language Shiki isn't bundled with:\n\n\`\`\`cobol\nIDENTIFICATION DIVISION.\n\`\`\`\n\nThe fix puts \`refresh()\` behind a lock:\n\n\`\`\`ts\nexport async function getSession(): Promise<Token> {\n  if (token.expired) {\n    await lock.run(() => refresh());\n  }\n  return token;\n}\n\`\`\`\n\n| case | before | after |\n| --- | --- | --- |\n| 2 concurrent requests | 2 refreshes | 1 refresh |\n| 10 concurrent requests | 10 refreshes | 1 refresh |\n\nExpected refreshes drop from n to 1. With retry backoff the wait is\n\n$$t = \\sum_{k=0}^{r} 2^k \\cdot 50\\,\\text{ms}$$"`.replaceAll(
		"\\`",
		"`",
	),
) as string;

function showcase(log: Log, agent: MockAgent): TranscriptEvent[] {
	const out: TranscriptEvent[] = [];
	const push = (e: Omit<TranscriptEvent, "id" | "ts">) => {
		const x = ev(log, agent, e);
		out.push(x);
		return x;
	};
	const call = (
		id: string,
		name: string,
		input: Record<string, unknown>,
		summary: string,
		text: string,
		extra: Record<string, unknown> = {},
	) => {
		push({
			role: "assistant",
			kind: "tool_call",
			text: "",
			tool: { name, callId: id, input },
		});
		return push({
			role: "tool",
			kind: "tool_result",
			text,
			tool: { name, callId: id, summary, ...extra },
		});
	};
	const imgFor = (x: TranscriptEvent) => [
		{
			id: `${x.id}#img1`,
			mediaType: "image/png" as const,
			url: imageUrl(agent.id, `${x.id}#img1`),
		},
	];
	const uImg = push({
		role: "user",
		kind: "text",
		text: "[image]",
		from: "you via pulsar (studio)",
	});
	uImg.images = imgFor(uImg);
	for (const e of [
		{
			role: "user" as const,
			kind: "text" as const,
			text: "Here's the flaky run from CI. Can you explain the refresh flow and fix it?",
			from: "you via pulsar (studio)",
		},
		{
			role: "assistant" as const,
			kind: "thinking" as const,
			text: "Two requests race on `token.expired`. Serialize with a lock; the second caller awaits the first refresh.",
		},
		{ role: "assistant" as const, kind: "text" as const, text: SHOWCASE_MD },
	])
		push(e);
	const res = call(
		"call_showcase",
		"Bash",
		{ command: "bun test auth --reporter=dots" },
		"41 passed \u00b7 2.8s",
		"[image]\n41 pass\n0 fail",
	);
	res.images = imgFor(res);
	push({
		role: "assistant",
		kind: "text",
		text: "Before I push, a wider check: who else calls `refresh()`, and does the full suite pass?",
	});
	for (const [id, name, input, sum, txt, ex] of parseJsonLines<
		[
			string,
			string,
			Record<string, unknown>,
			string,
			string,
			Record<string, unknown>?,
		]
	>(
		String.raw`["call_sc_6","Grep",{"pattern":"refresh\\(","path":"src","output_mode":"content"},"4 matches","src/middleware.ts:14:  if (expired) refresh()\nsrc/api.ts:88:  await refresh()\nsrc/auth/session.ts:12:    await lock.run(() => refresh())\nsrc/auth/token.ts:40:export async function refresh() {"]
["call_sc_8","TodoWrite",{"todos":[{"content":"Put refresh() behind a lock","status":"completed"},{"content":"Regression test for concurrent refreshes","status":"completed"},{"content":"Update middleware.ts caller","status":"in_progress"},{"content":"Push and update the PR description","status":"pending"}]},"","Todos updated."]
["call_sc_10","Bash",{"command":"git diff --stat origin/main...HEAD && BUN_ENV=test bun test --bail 2>&1 | tee /tmp/run.log | grep -E \"(pass|fail)\"","description":"Diff stat against main, then the full suite"},"1 failed \u00b7 exit 1"," src/auth/session.ts      |  6 ++++--\n test/refresh.test.ts     | 14 ++++++++++++++\n 2 files changed, 18 insertions(+), 2 deletions(-)\n\n\u2717 middleware > refreshes an expired token\n  expected 200, received 401\n  at test/middleware.test.ts:31:18\n\n312 pass\n1 fail",{"isError":true}]
["call_sc_12","Write",{"file_path":"src/middleware.ts","content":"import { getSession } from \"./auth/session\";\n\nexport async function auth(req: Request): Promise<Response | null> {\n  const token = await getSession();\n  if (!token) return new Response(\"unauthorized\", { status: 401 });\n  req.headers.set(\"authorization\", \`Bearer \${token.value}\`);\n  return null;\n}\n"},"+8","File created."]`,
	))
		call(id, name, input, sum, txt, ex);
	push({
		role: "peer",
		kind: "peer",
		text: "Heads up: I'm rebasing `main` in ~5 min. Push before then and I'll pick up your lock change.",
		from: "codex@apparish \u00b7 m_7a1",
	});
	return out;
}

export function logFor(agent: MockAgent): Log {
	let log = logs.get(agent.id);
	if (log) return log;
	const rand = rng(hash(agent.id));
	log = {
		events: [],
		seq: 0,
		rand,
		script: [],
		ts: agent.lastActive - 6 * 3_600_000,
	};
	const big = agent.fixed && agent.machine === "studio";
	if (agent === FIX.xss) log.events.push(...xssHistory(log, agent));
	else if (agent === BLOCKS || agent === OMP_BLOCKS) {
		const all = galleryEvents((imageId) => imageUrl(agent.id, imageId));
		for (const e of agent === OMP_BLOCKS
			? all.filter((x) => x.id.startsWith("omp:"))
			: all) {
			log.ts += 2000;
			log.events.push({ ...e, ts: log.ts });
		}
	} else {
		const target = big ? 360 : 40 + Math.floor(rand() * 60);
		while (log.events.length < target)
			for (const s of turn(log, agent)) log.events.push(...s);
		if (big) log.events.push(...showcase(log, agent));
		if (agent === FIX.omp) log.events.push(...pushedHistory(log, agent));
	}
	logs.set(agent.id, log);
	return log;
}

function upsert(log: Log, e: TranscriptEvent) {
	const i = log.events.findIndex((x) => x.id === e.id);
	if (i >= 0) log.events[i] = e;
	else log.events.push(e);
}

export function step(agent: MockAgent): TranscriptEvent[] {
	if (agent === BLOCKS) return [];
	const log = logFor(agent);
	if (log.script.length === 0) {
		for (const s of turn(log, agent, true)) {
			const e = s[0]!;
			if (e.kind === "text" && e.role === "assistant" && e.text.length > 24) {
				const words = e.text.split(" ");
				for (let i = 6; i < words.length; i += 6)
					log.script.push([{ ...e, text: words.slice(0, i).join(" ") }]);
				log.script.push([{ ...e }]);
			} else log.script.push(s);
		}
	}
	const out: TranscriptEvent[] = [];
	for (const e of log.script.shift() ?? []) {
		e.ts = Date.now();
		upsert(log, e);
		out.push(e);
		if (e.kind === "tool_result" && e.tool?.callId) {
			const call = log.events.find(
				(x) => x.kind === "tool_call" && x.tool?.callId === e.tool?.callId,
			);
			if (call?.tool) {
				const folded: TranscriptEvent = {
					...call,
					tool: {
						...call.tool,
						summary: e.tool.summary,
						isError: e.tool.isError,
					},
				};
				upsert(log, folded);
				out.push(folded);
			}
		}
	}
	return out;
}

export function page(agent: MockAgent, cursor: string | null, limit = 150) {
	const log = logFor(agent);
	if (agent === BLOCKS) limit = Math.max(limit, log.events.length);
	const end = cursor ? Math.max(0, Number(cursor)) : log.events.length;
	const start = Math.max(0, end - limit);
	return {
		events: log.events.slice(start, end),
		cursor: start > 0 ? String(start) : null,
		available: true,
	};
}
export const findImage = (agent: MockAgent, imageId: string) =>
	logFor(agent).events.find(
		(e) =>
			e.images?.some((i) => i.id === imageId) ||
			e.documents?.some((d) => d.id === imageId),
	) ?? null;
export function appendLine(
	agent: MockAgent,
	text: string,
	role: TranscriptEvent["role"] = "assistant",
	extra: Partial<TranscriptEvent> = {},
) {
	const log = logFor(agent);
	const e: TranscriptEvent = {
		id: `${agent.id}#rt${++log.seq}`,
		ts: Date.now(),
		role,
		kind: "text",
		text,
		...extra,
	};
	upsert(log, e);
	return e;
}
export function appendOperatorTurn(
	agent: MockAgent,
	text: string,
	messageId: string,
	machine = "studio",
) {
	const log = logFor(agent);
	const e: TranscriptEvent = {
		id: `${agent.id}#op${++log.seq}`,
		ts: Date.now(),
		role: "user",
		kind: "text",
		text,
		from: "You",
		pulsar: { sender: "operator", messageId, machine },
	};
	upsert(log, e);
	return e;
}
