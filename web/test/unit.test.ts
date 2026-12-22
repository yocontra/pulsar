import { describe, expect, test } from "bun:test";
import remarkMath from "remark-math";
import remarkParse from "remark-parse";
import { unified } from "unified";
import {
	installedApp,
	mobilePlatform,
	normalizeSend,
} from "../src/api/client.ts";
import { visible } from "../src/approval/visible.ts";
import { restoreEol } from "../src/features/files/FileReader.tsx";
import { parseHash } from "../src/lib/hash.ts";
import { parse, serialize, toggle } from "../src/lib/selector.ts";
import { bundledLanguages, createHighlighter } from "../src/lib/shiki.ts";
import { dollarGuard } from "../src/session/dollars.ts";
import {
	buildItems,
	chronological,
	mergeHistory,
	mergeLive,
} from "../src/session/items.ts";
import { evictSheets, isTranscriptMedia } from "../src/session/streamdown.tsx";
import { makeTranscriptEvent as ev } from "./helpers.tsx";

describe("web core helpers", () => {
	test("selector, visible(), merge rules & Task folding", () => {
		for (const s of [
			"*",
			"project=apparish machine=studio|desk",
			"role=reviewer ~1378",
			"codex@apparish",
		]) {
			const { query, error } = parse(s);
			expect([error, serialize(query)]).toEqual([null, s]);
		}
		let q = toggle(
			toggle(parse("project=apparish").query, "machine", "studio"),
			"machine",
			"desk",
		);
		expect(serialize(q)).toBe("project=apparish machine=studio|desk");
		q = toggle(toggle(q, "machine", "studio"), "machine", "desk");
		expect([
			serialize(q),
			serialize(q, "project"),
			parse("=x").error !== null,
			parse("project=").error !== null,
		]).toEqual(["project=apparish", "*", true, true]);

		expect([
			visible("rm -rf\tx\necho \u202etxt\u200b\u0007")
				.map((p) => p.text)
				.join(""),
			visible("a\u2009b\u3000c").filter((p) => p.mark === "ctl").length,
		]).toEqual(["rm·-rf→x\\necho·<U+202E>txt<U+200B><U+0007>", 2]);

		const call = ev("c1", 2, {
				kind: "tool_call",
				tool: { name: "Bash", callId: "x" },
			}),
			folded = {
				...call,
				tool: { name: "Bash", callId: "x", summary: "4 passed" },
			},
			live = mergeLive([ev("a", 1), call], [folded, ev("b", 3)]),
			m1 = mergeHistory([folded, ev("b", 3)], [ev("a", 1), call]),
			m2 = mergeHistory(
				[ev("1", 1), ev("4", 4), { ...ev("5", 5), text: "live" }],
				[ev("4", 4), ev("5", 5), ev("6", 6)],
			);
		expect([
			live.events.map((e) => e.id),
			live.events[1]!.tool?.summary,
			live.added,
			m1.map((e) => e.id),
			m1[1]!.tool?.summary,
			m2.map((e) => e.id),
			m2[2]!.text,
			chronological([ev("b", 2), ev("a", 1)]).map((e) => e.id),
		]).toEqual([
			["a", "c1", "b"],
			"4 passed",
			1,
			["a", "c1", "b"],
			"4 passed",
			["1", "4", "5", "6"],
			"live",
			["a", "b"],
		]);

		const items = buildItems([
			ev("t", 1, { kind: "tool_call", tool: { name: "Task", callId: "T" } }),
			ev("g", 2, {
				kind: "tool_call",
				tool: { name: "Grep", callId: "G" },
				sidechain: "T",
			}),
			ev("gr", 3, {
				kind: "tool_result",
				role: "tool",
				tool: { name: "Grep", callId: "G", summary: "2" },
				sidechain: "T",
			}),
			ev("tr", 4, {
				kind: "tool_result",
				role: "tool",
				tool: { name: "Task", callId: "T" },
			}),
		]);
		expect(items).toHaveLength(1);
		if (items[0]!.t === "task")
			expect([
				items[0]!.steps,
				items[0]!.result?.id,
				items[0]!.children[0]?.t,
			]).toEqual([1, "tr", "tool"]);
	});

	test("normalizeSend, shiki, dollarGuard, routes & mobile gating", async () => {
		const dry = normalizeSend({
				dryRun: true,
				count: 37,
				machines: 2,
				resolveToken: "rt_1",
				expiresAt: 0,
				preview: [],
				breakdown: [
					{ machineId: "m1", machine: "studio", count: 30 },
					{ machineId: "m2", machine: "desk", count: 7 },
				],
				totals: { wakes: 33, "inbox-only": 2, held: 0, refuses: 0, queued: 0 },
			}),
			real = normalizeSend({
				dryRun: false,
				count: 2,
				totals: { sent: 2 },
				message: {
					id: "m_1",
					threadId: "m_1",
					fromId: "user:me",
					fromName: "user",
					to: "x",
					body: "hi",
					priority: "normal",
					replyTo: null,
					expectReply: false,
					createdAt: 0,
				},
				receipts: [
					{
						messageId: "m_1",
						agentId: "a",
						agentName: "a",
						state: "sent",
						via: null,
						detail: null,
						updatedAt: 0,
						machineId: "m1",
						machine: "studio",
					},
				],
			});
		expect([
			dry.total,
			dry.machines,
			dry.resolveToken,
			dry.messageId,
			dry.counts.wakes,
			dry.breakdown.map((b) => b.machine),
			real.messageId,
			real.total,
			real.machines,
			real.counts.sent,
		]).toEqual([
			37,
			2,
			"rt_1",
			undefined,
			33,
			["studio", "desk"],
			"m_1",
			2,
			1,
			2,
		]);

		expect(["ts" in bundledLanguages, "cobol" in bundledLanguages]).toEqual([
			true,
			false,
		]);
		const h = await createHighlighter({
			langs: ["typescript"],
			themes: ["github-light", "github-dark"],
		});
		await expect(
			createHighlighter({ langs: ["cobol"], themes: ["github-light"] }),
		).rejects.toThrow();
		expect(
			new Set(
				h
					.codeToTokens("const x: number = 1", {
						lang: "ts",
						themes: { light: "github-light", dark: "github-dark" },
					})
					.tokens[0]!.map((t) => JSON.stringify(t.htmlStyle ?? t.color)),
			).size,
		).toBeGreaterThan(1);

		const math = (text: string) => {
			const p = unified()
					.use(remarkParse)
					.use(remarkMath, { singleDollarTextMath: true })
					.use(dollarGuard),
				found: string[] = [],
				walk = (n: { type?: string; value?: string; children?: unknown[] }) => {
					if (n.type === "inlineMath" || n.type === "math")
						found.push(n.value ?? "");
					for (const c of n.children ?? []) walk(c as typeof n);
				};
			walk(p.runSync(p.parse(text), text) as { children?: unknown[] });
			return found;
		};
		expect([
			math("so $x^2$ and $y$ hold"),
			math("$$e = mc^2$$"),
			math("$5 and $6"),
			math("use $HOME and $PATH"),
		]).toEqual([["x^2", "y"], ["e = mc^2"], [], []]);

		const mm = (matches: boolean) => () => ({ matches });
		expect([
			isTranscriptMedia("/api/v1/agents/claude%3Ax/transcript/images/img_1"),
			isTranscriptMedia("/api/v1/events"),
			parseHash(`#/a/${encodeURIComponent("peer/codex:root/sub:child")}`),
			parseHash("#/a/%E0"),
			parseHash("#/a/claude%3Ax"),
			mobilePlatform({
				userAgent: "Mozilla/5.0 (iPhone; CPU iPhone OS 18_0) Safari",
				maxTouchPoints: 0,
			}),
			mobilePlatform({
				userAgent: "Mozilla/5.0 (Macintosh; Intel Mac OS X) Chrome/130",
				maxTouchPoints: 0,
			}),
			installedApp({ matchMedia: mm(true) }),
			installedApp({ matchMedia: mm(false), navigator: {} }),
		]).toEqual([
			true,
			false,
			{ view: "subagent", id: "peer/codex:root/sub:child" },
			{ view: "home" },
			{ view: "agent", id: "claude:x" },
			true,
			false,
			true,
			false,
		]);
	});

	test("selector text alternatives, live diagram sheets & CRLF saves", () => {
		expect(serialize(parse("q=claude|codex").query)).toBe("~claude|codex");
		expect(serialize(parse("~claude|codex").query)).toBe("~claude|codex");

		const sheets = Array.from({ length: 5 }, (_, i) => i);
		expect(evictSheets(sheets, 3, (s) => s === 0)).toEqual([1]);
		expect(sheets).toEqual([0, 2, 3, 4]);
		expect(evictSheets(sheets, 3, () => false)).toEqual([0]);
		expect(sheets).toEqual([2, 3, 4]);

		expect(restoreEol("a\r\nb\r\n", "a\nb\nc\n")).toBe("a\r\nb\r\nc\r\n");
		expect(restoreEol("a\r\nb\r\n", "a\r\nb\r\n")).toBe("a\r\nb\r\n");
		expect(restoreEol("a\nb\n", "a\nb\nc\n")).toBe("a\nb\nc\n");
	});
});
