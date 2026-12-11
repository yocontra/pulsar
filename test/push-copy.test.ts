import { expect, test } from "bun:test";
import type { Approval, LimitWarning } from "../src/http/wire.ts";
import {
	approvalNotice,
	BODY_MAX,
	clean,
	clip,
	duration,
	firstSentence,
	generic,
	limitNotice,
	plainError,
	securityNotice,
	TITLE_MAX,
	turnNotice,
} from "../src/service/push-copy.ts";
import { summarizeTurn } from "../src/service/turn-summary.ts";
import type { TranscriptEvent } from "../src/transcripts/types.ts";

const who = { name: "auth-fix", project: "webshop", machine: null };
const REF = "AbCdEfGhIjKlMnOpQrStUv";
const TOKEN = "ghp_abcdefghijklmnopqrstuvwxyz0123456789";

const approval = (over: Partial<Approval> = {}): Approval => ({
	requestId: "req-1",
	agentId: "claude:s1",
	machine: "studio",
	tool: "Bash",
	input: { command: "bun test auth" },
	inputHash: "0",
	cwd: "/home/dev/webshop",
	branch: "main",
	createdAt: 0,
	expiresAt: 0,
	state: "pending",
	sessionRules: null,
	...over,
});

const fits = (n: { title: string; body: string }) => {
	expect(n.title.length).toBeLessThanOrEqual(TITLE_MAX);
	expect(n.body.length).toBeLessThanOrEqual(BODY_MAX);
	expect(`${n.title} ${n.body}`).not.toContain("!");
};

test("clip, clean, firstSentence, duration & notices", () => {
	expect([
		clip("the quick brown fox jumps", 15),
		clean(`**Done**: \`GITHUB_TOKEN=${TOKEN}\``),
		clean("# Title\n- [link](https://x.test)‮evil\u0007"),
		firstSentence("Fixed session.ts. Then ran tests."),
		duration(45_000),
		duration(74 * 3_600_000),
	]).toEqual([
		"the quick…",
		"Done: GITHUB_TOKEN=[redacted]",
		"Title link evil",
		"Fixed session.ts.",
		"45 s",
		"3 days 2 h",
	]);

	const n = approvalNotice(approval(), REF);
	expect(n).toEqual({
		title: "Approval needed",
		body: "Open Pulsar to review.",
		tag: `agent:${REF}`,
		url: "/#/approval/claude%3As1",
	});
	fits(n);
	const q = {
		id: "q",
		question: "deploy --target private-host",
		multiSelect: false,
		options: [],
		allowOther: false,
	};
	const qn = approvalNotice(
		approval({
			kind: "question",
			prompt: { kind: "question", questions: [q, { ...q, id: "r" }] },
		}),
		REF,
	);
	expect(qn.body).toBe("Open Pulsar to answer 2 questions.");
	expect(qn.title).not.toContain("private");
	expect(
		approvalNotice(
			approval({
				requestId: "presence.123",
				kind: "confirm",
				prompt: { kind: "confirm", title: "Confirm", message: "Asked" },
			}),
			REF,
		).title,
	).toBe("Confirm it's you");

	const at = 1_000_000;
	const fin = turnNotice(
		"finished",
		"claude:s1",
		who,
		REF,
		{ text: "Fixed race. Tests pass.", startedAt: at - 4 * 60_000, files: 3 },
		at,
	);
	expect(fin).toEqual({
		title: "auth-fix finished",
		body: "Fixed race. · webshop · 4 min · 3 files changed",
		tag: `agent:${REF}`,
		url: "/#/a/claude%3As1",
	});
	fits(fin);
	expect(
		turnNotice(
			"failed",
			"a",
			who,
			REF,
			{
				error:
					'API Error: 529 {"type":"error","error":{"type":"overloaded_error"}}',
			},
			at,
		),
	).toMatchObject({
		title: "auth-fix stopped with an error",
		body: "The model service is overloaded. Try again soon. · webshop",
	});
	expect(plainError("You've hit your limit · resets 3pm (Europe/Paris)")).toBe(
		"Usage limit reached. Resets 3pm.",
	);

	const w: LimitWarning = {
		harness: "claude",
		label: "Weekly",
		level: 95,
		reached: false,
		usedPercent: 96,
		resetsAt: 10_000_000 + 2 * 3_600_000 + 10 * 60_000,
	};
	expect(limitNotice(w, "Claude Code", null, 10_000_000)).toEqual({
		title: "Claude Code at 96% of weekly limit",
		body: "Resets in 2 h 10 min. Usage page has the details.",
		tag: "limit:claude:Weekly",
		url: "/#/usage",
	});
	expect(
		limitNotice(
			{ ...w, reached: true, level: 100 },
			"Claude Code",
			null,
			10_000_000,
		).title,
	).toBe("Claude Code hit its weekly limit");
	expect(
		securityNotice({
			kind: "passkey-added",
			message: "New passkey 'Laptop' added on studio",
			node: "studio",
			at: 0,
		}).title,
	).toBe("New passkey added");
	expect(generic("approval", n).body).not.toContain("auth-fix");
	expect(
		turnNotice("finished", "a", who, REF, { text: `Set API_KEY=${TOKEN}` })
			.body,
	).not.toContain("ghp_");
});

test("summarizeTurn", () => {
	const ev = (over: Partial<TranscriptEvent>): TranscriptEvent => ({
		id: String(Math.random()),
		ts: 0,
		role: "assistant",
		kind: "text",
		text: "",
		...over,
	});
	expect(
		summarizeTurn(
			[
				ev({ role: "user", text: "old", ts: 1 }),
				ev({ id: "turn-b", role: "user", text: "fix it", ts: 100 }),
				ev({
					kind: "tool_call",
					tool: {
						name: "Edit",
						done: true,
						callId: "1",
						input: { file_path: "/r/a.ts" },
					},
				}),
				ev({
					kind: "tool_call",
					tool: { name: "Read", callId: "4", input: { file_path: "/r/c.ts" } },
				}),
				ev({ text: "sub", sidechain: "t1" }),
				ev({ id: "end", ts: 110, text: `Done. Set API_KEY=${TOKEN} in .env` }),
			],
			false,
		),
	).toEqual({
		event: "end",
		turnId: "turn-b",
		resultAt: 110,
		startedAt: 100,
		files: 1,
		text: "Done. Set API_KEY=[redacted] in .env",
	});
	expect(
		summarizeTurn(
			[
				ev({ id: "turn-f", role: "user", text: "go", ts: 5 }),
				ev({ id: "err", ts: 9, text: "API Error: 529 overloaded" }),
			],
			true,
		),
	).toEqual({
		event: "err",
		turnId: "turn-f",
		resultAt: 9,
		startedAt: 5,
		error: "API Error: 529 overloaded",
	});
});
