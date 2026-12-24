import { describe, expect, test } from "bun:test";
import type { AgentRow, AttentionItem } from "../src/api/types.ts";
import TerminalCard from "../src/approval/TerminalCard.tsx";
import {
	makeApproval,
	makeAttentionItem,
	html as renderHtml,
} from "./helpers.tsx";

const agent = {
	id: "claude:s1",
	name: "pg-accel-2a",
	machine: "studio",
	harness: "claude",
	project: "pg",
	needsYou: {
		reason: "terminal",
		since: 0,
		detail: "Waiting in the terminal: permission prompt",
	},
} as unknown as AgentRow;
const expired = makeApproval({
	agentId: agent.id,
	input: { command: "psql -c 'vacuum'​", description: "Vacuum the db" },
	cwd: "/Users/me/pg",
	branch: "main",
	expiresAt: 540_000,
	state: "expired",
	sessionRules: ["Bash(psql *)"],
	outcome: "Expired: the agent's own prompt decides",
});
const item = (over: Partial<AttentionItem>) =>
	makeAttentionItem({ agent, ...over });
const html = (i: AttentionItem, mobile = false) =>
	renderHtml(<TerminalCard item={i} mobile={mobile} />);
const noAnswer = (h: string) => {
	expect(h).not.toMatch(/Allow|Deny|Expires|first answer wins|role="timer"/);
};

describe("terminal card", () => {
	test("expired, not-sent, phone commands, and remote terminal cards stay read-only", () => {
		const exp = html(item({ terminal: { why: "expired", approval: expired } }));
		expect(exp).toMatch(
			/Answer in the terminal on studio[\s\S]*The app&#x27;s time to answer ran out\.[\s\S]*asks to run[\s\S]*Vacuum the db[\s\S]*psql[\s\S]*mk-ctl">&lt;U\+200B&gt;[\s\S]*Copy command/,
		);
		expect(exp).not.toContain("Bash(psql *)");
		noAnswer(exp);
		expect(exp.match(/<button/g)?.length).toBe(1);

		for (const mobile of [false, true]) {
			const h = html(item({ terminal: { why: "not-sent" } }), mobile);
			expect(h).toMatch(
				/Answer in the terminal on studio[\s\S]*This prompt wasn&#x27;t sent to the app\.[\s\S]*pg-accel-2a is waiting in its terminal: permission prompt\./,
			);
			expect(h).not.toContain("<button");
			noAnswer(h);
		}

		const outside = html(
			item({
				agent: { ...agent, pid: 42, cwd: "/Users/me/pg" } as AgentRow,
				terminal: { why: "not-sent" },
			}),
		);
		expect(outside).toContain("runs outside tmux on studio");
		expect(outside).not.toContain("shell");

		const cmds = html(
			item({
				agent: { ...agent, hasTranscript: true, cwd: "/repo" },
				terminal: {
					why: "not-sent",
					commands: ["printf first", "echo second\u200b"],
				},
			}),
			true,
		);
		expect(cmds).toMatch(
			/\/repo[\s\S]*first[\s\S]*second[\s\S]*&lt;U\+200B&gt;/,
		);
		expect(cmds).not.toContain("Hand off");
		noAnswer(cmds);

		const plain = html(item({}));
		expect(plain).toContain("Answer in the terminal on studio");
		expect(plain).not.toMatch(/ran out|wasn&#x27;t sent/);
	});
});
