import { afterAll, describe, expect, test } from "bun:test";
import fs from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { builtinsFor } from "../src/harnesses/builtins.ts";
import type { ApiResult } from "../src/harnesses/opencode-api.ts";
import type { ControlOutcome } from "../src/http/wire.ts";
import type { Caller } from "../src/service/caller.ts";
import { frontmatter } from "../src/service/catalog.ts";
import * as ctrl from "../src/service/controls.ts";
import { readRecordedMode } from "../src/service/recorded-mode.ts";
import type { Agent } from "../src/types.ts";

/**
 * Modes and slash commands (src/service/controls.ts) on fakes: a pane that
 * draws what the real TUIs draw (the shapes test/screens.test.ts reads from
 * captured fixtures), a fake Codex app-server, a fake OpenCode API and a
 * fake pulsar extension. Nothing here reaches tmux or a real agent.
 */

const dir = fs.mkdtempSync(join(tmpdir(), "pulsar-controls-"));
afterAll(() => fs.rmSync(dir, { recursive: true, force: true }));

const agent = (over: Partial<Agent> = {}): Agent => ({
	id: "claude:s1",
	name: "a",
	harness: "claude",
	sessionId: "s1",
	pid: 4242,
	cwd: join(dir, "proj"),
	project: null,
	branch: null,
	tags: [],
	status: "idle",
	model: null,
	activity: null,
	inbound: "accept",
	registered: true,
	reach: "push",
	lastSeen: 0,
	createdAt: 0,
	meta: {},
	...over,
});
const aOf = (h: string, sid = "1", over: Partial<Agent> = {}) =>
	agent({ id: `${h}:${sid}`, harness: h, sessionId: sid, ...over });
const mkFile = (p: string, text: string) => {
	fs.mkdirSync(join(p, ".."), { recursive: true });
	fs.writeFileSync(p, text);
};

const RULE = "─".repeat(60);
const CLAUDE_CYCLE = ["default", "acceptEdits", "plan", "auto"];
const FULL_CYCLE = [...CLAUDE_CYCLE.slice(0, 3), "bypassPermissions", "auto"];
const FOOTER: Record<string, string> = {
	default: "⏸ manual mode on · ? for shortcuts",
	acceptEdits: "⏵⏵ accept edits on (shift+tab to cycle)",
	plan: "⏸ plan mode on (shift+tab to cycle)",
	auto: "⏵⏵ auto mode on (shift+tab to cycle)",
	bypassPermissions: "⏵⏵ bypass permissions on (shift+tab to cycle)",
	dontAsk: "⏵⏵ don't ask on (shift+tab to cycle)",
};
const CODEX_MODES = [
	{ name: "Plan", mode: "plan", model: null, reasoning_effort: "medium" },
	{ name: "Default", mode: "default", model: null, reasoning_effort: null },
];
type PaneH = "claude" | "codex" | "opencode" | "pi" | "omp";

/** A pane that behaves like the harness TUI for the keys Pulsar sends. */
function makePane(h: PaneH, cycle: string[], mode = cycle[0]!) {
	let pend: string | null = null;
	const p = {
		harness: h,
		cycle,
		mode,
		input: "",
		dialog: false,
		lag: 0,
		submitted: [] as string[],
		keys: [] as string[],
		render(): string {
			if (pend !== null && p.lag-- <= 0) {
				p.input += pend;
				pend = null;
			}
			if (p.dialog)
				return "Quick safety check: trust this folder?\n❯ No, exit\n  Yes, I trust this folder\nEnter to confirm\n";
			const dim = (s: string) => `\x1b[2m${s}\x1b[0m`;
			const map: Record<PaneH, string> = {
				pi: `${RULE}\n${p.input}\n${RULE}\n/tmp/x\n0.0%/66k (auto)    test`,
				omp: `π > test ▶───\n╰─ ${p.input}`,
				claude: `${RULE}\n\x1b[39m❯ ${p.input || dim('Try "fix lint errors"')}\n${RULE}\n  ${FOOTER[p.mode] ?? "?"}\n`,
				codex: `\x1b[1m›\x1b[0m ${p.input || dim("Ask Codex to do anything")}\n\n  GPT high · /tmp/x\n  ? for shortcuts   ${p.mode === "plan" ? "Plan mode (⇧tab to cycle)" : ""}\n`,
				opencode: `┃\n┃  ${p.input || "\x1b[38;2;128;128;128mAsk anything…"}\n┃\n┃  ${p.mode === "plan" ? "Plan" : "Build"} · Model\n/tmp/x   shift+tab agents  ctrl+p commands\n`,
			};
			return map[h];
		},
		press(ks: string[]) {
			for (const k of ks) {
				p.keys.push(k);
				if (k === "BTab")
					p.mode = cycle[(cycle.indexOf(p.mode) + 1) % cycle.length]!;
				else if (k === "Enter") {
					p.submitted.push(p.input);
					p.input = "";
				}
			}
		},
		type(t: string) {
			p.keys.push(`text:${t}`);
			if (p.lag > 0) pend = t;
			else p.input += t;
		},
	};
	return p;
}
type FakePane = ReturnType<typeof makePane>;
const claudePane = (mode = "default", cycle = CLAUDE_CYCLE) =>
	makePane("claude", cycle, mode);

interface RigOpts {
	pane?: FakePane | null;
	loggedMode?: string;
	codexReady?: boolean;
	codex?: { model?: string; effort?: string; config?: Record<string, unknown> };
	opencode?: (m: string, path: string, body?: unknown) => ApiResult;
	extension?: (req: Record<string, unknown>) => Record<string, unknown> | null;
	home?: string;
	version?: string | null;
	agents?: Agent[];
	lookup?: (id: string) => Agent | undefined;
	commandChild?: (id: string) => Promise<Agent | undefined>;
	ports?: Partial<ctrl.ControlPorts>;
}
function codexReply(m: string, p: unknown, o: RigOpts, pane: FakePane | null) {
	if (m === "thread/read")
		return {
			thread: {
				id: "t",
				model: o.codex?.model ?? "gpt-x",
				...(o.codex?.effort && { reasoningEffort: o.codex.effort }),
			},
		};
	if (m === "config/read") return { config: o.codex?.config ?? {} };
	if (m === "collaborationMode/list") return { data: CODEX_MODES };
	if (m === "thread/settings/update" && pane)
		pane.mode = (
			p as { collaborationMode: { mode: string } }
		).collaborationMode.mode;
	return {};
}
const noOc: ApiResult = { ok: false, status: 404, error: "404" };
function rig(opts: RigOpts = {}) {
	const pane = opts.pane ?? null;
	const codexCalls: Array<[string, unknown]> = [];
	const opencodeCalls: Array<{ method: string; path: string; body?: unknown }> =
		[];
	const agents = opts.agents ?? [agent()];
	let c: ctrl.Controls;
	const emit = (ev: string, d: unknown) => {
		if (ev !== "control") return;
		const req = d as Record<string, unknown>;
		const ans = opts.extension!(req);
		if (ans)
			queueMicrotask(() =>
				c.answer(agents[0]!.id, { requestId: req.requestId, ...ans }),
			);
	};
	const ext = opts.extension ? ({ emit } as Caller) : undefined;
	c = new ctrl.Controls({
		lookup: opts.lookup ?? ((id) => agents.find((a) => a.id === id)),
		commandChild: opts.commandChild,
		sessions: { extensionFor: () => ext },
		catalog: {
			home: () => opts.home ?? join(dir, "empty-home"),
			version: async () => opts.version ?? null,
		},
		ports: {
			pane: async () => (pane ? "%7" : null),
			capture: async () => pane?.render() ?? null,
			keys: async (_p, ks) => {
				pane!.press(ks);
				return { ok: true };
			},
			text: async (_p, t) => {
				pane!.type(t);
				return { ok: true };
			},
			sleep: async () => {},
			codexReady: async () => opts.codexReady ?? false,
			codex: async (calls) => {
				codexCalls.push(...calls);
				return calls.map(([m, p]) => codexReply(m, p, opts, pane));
			},
			opencode: async (method, path, body) => {
				opencodeCalls.push({
					method,
					path,
					...(body !== undefined && { body }),
				});
				return opts.opencode?.(method, path, body) ?? noOc;
			},
			recordedMode: async () => opts.loggedMode ?? null,
			...opts.ports,
		},
	});
	return { c, pane, codexCalls, opencodeCalls };
}
type Rig = ReturnType<typeof rig>;
type Want = ControlOutcome | Record<string, unknown>;
async function act(p: Promise<{ result: ControlOutcome }>, want: Want) {
	const r = await p;
	if (typeof want === "string") expect(r.result).toBe(want);
	else expect(r).toMatchObject(want);
}
const run = (r: Rig, a: Agent, cmd: string, want?: Want) =>
	want ? act(r.c.run(a, cmd), want) : r.c.run(a, cmd);
const set = (r: Rig, a: Agent, m: string, want?: Want) =>
	want ? act(r.c.setMode(a, m), want) : r.c.setMode(a, m);
const chkModes = async (r: Rig, id: string, want: Record<string, unknown>) =>
	expect(await r.c.modes(id)).toMatchObject(want);
const chkCmds = async (r: Rig, id: string, want: Record<string, unknown>) =>
	expect(await r.c.commands(id)).toMatchObject(want);
const extRig = (
	h: string,
	ext: RigOpts["extension"],
	sid = "1",
	over?: Partial<Agent>,
) => {
	const a = aOf(h, sid, over);
	return { a, ...rig({ agents: [a], extension: ext }) };
};
const okR = (via: string, mode?: string) => ({
	result: "ok",
	via,
	...(mode && { mode }),
});

describe("parsing", () => {
	test("a command line is one line: / and a name, then arguments", () => {
		expect(ctrl.parseCommand("/compact")).toEqual({
			name: "compact",
			args: "",
		});
		expect(ctrl.parseCommand("/gh:review 123 --fast")).toEqual({
			name: "gh:review",
			args: "123 --fast",
		});
		for (const b of [
			..."compact,/ compact,/compact\nrm -rf /,/x \x1b[A".split(","),
			`/x ${"a".repeat(5000)}`,
		])
			expect(ctrl.parseCommand(b)).toBeNull();
	});

	test("the most recent complete Codex mode survives long tool output and changes", async () => {
		const file = join(dir, "codex-mode.jsonl");
		const ln = (type: string, payload: unknown) =>
			JSON.stringify({ type, payload });
		const row = (mode: string) =>
			ln("turn_context", { collaboration_mode: { mode } });
		const out = ln("response_item", {
			collaboration_mode: { mode: "default" },
			output: "x".repeat(5 * 1024 * 1024),
		});
		const init = [
			row("plan"),
			out,
			" ".repeat(256 * 1024 - 4),
			row("default").replace('"turn_context"', '"response_item"'),
			ln("turn_context", { output: row("default") }),
			"",
		].join("\n");
		const wf = (s: string) => fs.writeFileSync(file, s);
		const step = async (fn: () => void, want: string | null) => {
			fn();
			expect(await readRecordedMode("codex", file, "codex-id")).toBe(want);
		};
		await step(() => wf(init), "plan");
		await step(() => {}, "plan");
		await step(() => fs.appendFileSync(file, row("default")), "plan");
		await step(() => fs.appendFileSync(file, "\n"), "default");
		await step(() => wf(`${row("plan")}\n`), "plan");
		await step(() => wf(`${row("none")}\n`), null); // Same size, rewritten in place.
		await step(() => {
			fs.writeFileSync(`${file}.new`, `${row("plan")}\n`);
			fs.renameSync(`${file}.new`, file);
		}, "plan");
	});

	test("Claude reads the exact host row, never nested and sidechain content", async () => {
		const file = join(dir, "claude-mode.jsonl");
		const r = (t: string, s: string, m: string, sc?: boolean) =>
			JSON.stringify({
				type: t,
				sessionId: s,
				permissionMode: m,
				isSidechain: sc,
			});
		const nested = JSON.stringify({
			type: "user",
			sessionId: "own",
			isSidechain: false,
			payload: { permissionMode: "plan" },
		});
		fs.writeFileSync(
			file,
			[
				r("permission-mode", "own", "acceptEdits"),
				r("permission-mode", "other", "default"),
				r("user", "own", "plan", true),
				r("tool_result", "own", "plan", false),
				nested,
				"",
			].join("\n"),
		);
		expect(await readRecordedMode("claude", file, "own")).toBe("acceptEdits");
		fs.appendFileSync(file, `${r("user", "own", "plan", false)}\n`);
		expect(await readRecordedMode("claude", file, "own")).toBe("plan");
		expect(await readRecordedMode("claude", file, "other")).toBe("default");
		expect(await readRecordedMode("pi", file, "own")).toBeNull();
	});

	test("Claude's cycle: the modes passed on the way", () => {
		expect(ctrl.claudePath("default", "plan")).toEqual(["acceptEdits"]);
		expect(ctrl.claudePath("plan", "default")).toEqual([
			"bypassPermissions",
			"auto",
		]);
		expect(ctrl.claudePath("auto", "default")).toEqual([]);
	});

	test("front matter: plain, quoted and block values", () => {
		const fm = frontmatter(
			'---\nname: gh\ndescription: >\n  Reviews PRs\n  and pushes.\nargument-hint: "<pr>"\nuser-invocable: false\n---\nbody',
		);
		expect(fm).toEqual({
			name: "gh",
			description: "Reviews PRs and pushes.",
			"argument-hint": "<pr>",
			"user-invocable": "false",
		});
		expect(frontmatter("no front matter")).toEqual({});
	});
});

describe("whose pane it is", () => {
	// pid → [ppid, args]
	const tree: Record<number, [number, string]> = {
		10: [1, "tmux"],
		20: [10, "-zsh"],
		30: [20, "claude"],
		40: [30, "/bin/zsh -c npm test"],
		50: [40, "claude -p review this"],
		60: [20, "codex"],
		61: [60, "codex"],
	};
	const proc = (p: number) =>
		tree[p] ? { ppid: tree[p]![0], args: tree[p]![1] } : undefined;
	const hOf = (s: string) => {
		const e = s.split(/\s+/)[0];
		return e === "claude" || e === "codex" ? { id: e } : null;
	};
	test.each([
		["the agent started from the pane's shell owns it", 30, 20, true],
		[
			"a session started inside another agent's tool call does not",
			50,
			20,
			false,
		],
		["a launcher of the same harness right above is fine", 61, 20, true],
		["a pane not up the chain is not its pane", 30, 99, false],
	])("%s", (_l, pid, panePid, want) =>
		expect(ctrl.ownsPane(pid, panePid, proc, hOf)).toBe(want),
	);
});

describe("Claude Code modes (tmux, Shift+Tab)", () => {
	test("reads the mode live from the footer", async () => {
		const m = await rig({ pane: claudePane("plan") }).c.modes("claude:s1");
		expect(m).toMatchObject({ current: "plan", live: true, canSwitch: true });
		expect(m.modes.map((x) => x.id)).toEqual(FULL_CYCLE);
	});

	test("not in tmux: the last mode its log recorded, and why it can't switch", () =>
		chkModes(rig({ loggedMode: "acceptEdits" }), "claude:s1", {
			current: "acceptEdits",
			live: false,
			canSwitch: false,
			reason: expect.stringContaining("tmux"),
		}));

	const cm = async (
		s: string,
		t: string,
		want: Want,
		k?: string[],
		cycle = CLAUDE_CYCLE,
		busy = false,
	) => {
		const pane = claudePane(s, cycle);
		await set(rig({ pane }), agent(busy ? { status: "busy" } : {}), t, want);
		if (k) expect(pane.keys).toEqual(k);
	};
	test("presses Shift+Tab until the footer shows the target", () =>
		cm("default", "plan", okR("tmux", "plan"), ["BTab", "BTab"]));
	test("already there: no key", () => cm("auto", "auto", "ok", []));
	test("a mode off this session's cycle: one full turn, then unsupported", () =>
		cm(
			"default",
			"bypassPermissions",
			{
				result: "unsupported",
				detail: expect.stringContaining("not available"),
				mode: "default",
			},
			["BTab", "BTab", "BTab", "BTab"],
		));
	test("mid-turn, a start mode Pulsar does not list (don't ask) is refused", () =>
		cm("dontAsk", "default", "busy", [], ["dontAsk", "default"], true));
	test("mid-turn, a safe path is fine", () =>
		cm("default", "plan", "ok", undefined, CLAUDE_CYCLE, true));
	test("an unknown mode id", () => cm("default", "build", "unsupported"));

	test("mid-turn, a path through a permissive mode is refused before any key", async () => {
		const pane = claudePane("plan");
		await set(rig({ pane }), agent({ status: "busy" }), "default", "busy");
		expect(pane.keys).toEqual([]);
		// The same switch while idle goes ahead.
		await set(rig({ pane }), agent(), "default", {
			result: "ok",
			mode: "default",
		});
	});

	test("mid-turn, never into a mode that runs tools without asking", async () => {
		for (const [from, to] of [
			["plan", "bypassPermissions"],
			["acceptEdits", "bypassPermissions"],
			["bypassPermissions", "auto"],
			["default", "auto"],
		] as const) {
			const pane = claudePane(from, FULL_CYCLE);
			const r = await set(rig({ pane }), agent({ status: "busy" }), to);
			expect({ from, to, result: (r as { result: string }).result }).toEqual({
				from,
				to,
				result: "busy",
			});
			expect(pane.keys).toEqual([]);
		}
	});

	test("someone's unsent text, or a dialog: nothing is pressed", async () => {
		const pane = claudePane("default");
		pane.input = "half a thought";
		await set(rig({ pane }), agent(), "plan", "busy");
		pane.input = "";
		pane.dialog = true;
		await set(rig({ pane }), agent(), "plan", "blocked");
		expect(pane.keys).toEqual([]);
	});
});

describe("slash commands typed into the terminal", () => {
	test("Claude: typed into the empty input, then Enter", async () => {
		const pane = claudePane();
		await run(
			rig({ pane }),
			agent(),
			"/compact keep the API notes",
			okR("tmux"),
		);
		expect(pane.keys).toEqual(["text:/compact keep the API notes", "Enter"]);
		expect(pane.submitted).toEqual(["/compact keep the API notes"]);
	});

	test("a slow terminal: Enter waits until the text shows", async () => {
		const pane = claudePane();
		pane.lag = 3;
		await run(rig({ pane }), agent(), "/recap", "ok");
		expect(pane.submitted).toEqual(["/recap"]);
	});

	test("the text never shows: no Enter, and it is taken back", async () => {
		const pane = claudePane();
		pane.lag = 1000;
		await run(rig({ pane }), agent(), "/recap", {
			result: "failed",
			detail: expect.stringContaining("taken back"),
		});
		expect(pane.keys).not.toContain("Enter");
		expect(pane.keys.filter((k) => k === "BSpace")).toHaveLength(
			"/recap".length,
		);
	});

	const noRun = async (
		lines: string[],
		want: Want,
		pane: FakePane | null = claudePane(),
		a = agent(),
	) => {
		const r = rig({ pane, agents: [a] });
		for (const l of lines) await run(r, a, l, want);
		if (pane) expect(pane.keys).toEqual([]);
	};
	test("unsent text in the terminal: nothing typed", () =>
		noRun(
			["/compact"],
			"busy",
			Object.assign(claudePane(), { input: "my draft" }),
		));
	test("a dialog on screen: nothing typed", () =>
		noRun(
			["/compact"],
			"blocked",
			Object.assign(claudePane(), { dialog: true }),
		));
	test("a line that is not one command is refused before the terminal", () =>
		noRun(["/compact\n!rm -rf ~", "hello", "/x\x1b[A"], "failed"));
	test("not in tmux: unsupported, with the reason", () =>
		noRun(
			["/compact"],
			{ result: "unsupported", detail: expect.stringContaining("tmux") },
			null,
		));
	test("a harness Pulsar cannot read is never typed into", () =>
		noRun(["/help"], "unsupported", claudePane(), aOf("cursor")));
});

describe("Codex", () => {
	const effortOf = (calls: Array<[string, unknown]>) =>
		(
			calls.find(([m]) => m === "thread/settings/update")![1] as {
				collaborationMode: { settings: { reasoning_effort: string } };
			}
		).collaborationMode.settings.reasoning_effort;

	test("no pane: the mode through the app-server, with the effort Shift+Tab applies", async () => {
		const a = aOf("codex", "t1");
		// The operator's config, as the TUI reads it for each mode.
		const cfg = {
			model_reasoning_effort: "high",
			plan_mode_reasoning_effort: "xhigh",
		};
		const r = rig({
			codexReady: true,
			codex: { model: "gpt-6", effort: "high", config: cfg },
			agents: [a],
		});
		await set(r, a, "plan", okR("codex-app-server", "plan"));
		const settings = {
			model: "gpt-6",
			reasoning_effort: "xhigh",
			developer_instructions: null,
		};
		expect(r.codexCalls).toEqual([
			["thread/read", { threadId: "t1" }],
			["collaborationMode/list", {}],
			["config/read", { cwd: a.cwd }],
			[
				"thread/settings/update",
				{ threadId: "t1", collaborationMode: { mode: "plan", settings } },
			],
		]);
		// Back to Default: the configured default effort.
		r.codexCalls.length = 0;
		await set(r, a, "default");
		expect(effortOf(r.codexCalls)).toBe("high");
	});

	test("nothing configured: the mode preset's effort", async () => {
		const a = aOf("codex", "t1");
		const r = rig({ codexReady: true, agents: [a] });
		await set(r, a, "plan");
		expect(effortOf(r.codexCalls)).toBe("medium");
	});

	test.each([
		["in its pane: Shift+Tab, as the operator would press it", true],
		["no app-server: Shift+Tab in its pane", false],
	])("%s", async (_l, codexReady) => {
		const pane = makePane("codex", ["default", "plan"]);
		const a = aOf("codex", "t1");
		const r = rig({ pane, codexReady, agents: [a] });
		await set(r, a, "plan", okR("tmux", "plan"));
		if (codexReady) expect(r.codexCalls).toEqual([]);
		expect(pane.keys).toEqual(["BTab"]);
	});

	test("mid-turn: refused, as the TUI does", async () => {
		const a = aOf("codex", "t1", { status: "busy" });
		const r = rig({
			pane: makePane("codex", ["default", "plan"]),
			codexReady: true,
			agents: [a],
		});
		await set(r, a, "plan", "busy");
		expect(r.codexCalls).toEqual([]);
	});

	test("a skill runs as a `$name` mention; a command as typed", async () => {
		const home = join(dir, "codex-home");
		mkFile(
			join(home, ".codex/skills/lint-fix/SKILL.md"),
			"---\nname: lint-fix\ndescription: Fix lint\n---\n",
		);
		const pane = makePane("codex", ["default", "plan"]);
		const a = aOf("codex", "t1");
		const r = rig({ pane, home, agents: [a] });
		await run(r, a, "/lint-fix src/", "ok");
		await run(r, a, "/compact", "ok");
		expect(pane.submitted).toEqual(["$lint-fix src/", "/compact"]);
	});
});

describe("OpenCode", () => {
	const ok = (body: unknown = null): ApiResult => ({ ok: true, body });
	const api =
		(state: { agent: string }) =>
		(m: string, path: string, body?: unknown): ApiResult => {
			if (path.startsWith("/api/command"))
				return ok({ data: [{ name: "review", description: "Review" }] });
			if (path.startsWith("/api/skill"))
				return ok({
					data: [{ id: "sk_1", name: "gh", description: "GitHub" }],
				});
			if (m === "POST" && path.endsWith("/agent")) {
				state.agent = (body as { agent: string }).agent;
				return ok();
			}
			if (m === "GET" && path === "/api/session/ses1")
				return ok({ data: { id: "ses1", agent: state.agent } });
			return ok();
		};
	const posts = (calls: Rig["opencodeCalls"]) =>
		calls.filter((c) => c.method === "POST");
	const qBody = (text: string, extra = {}) => ({
		text,
		delivery: "queue",
		resume: true,
		...extra,
	});

	test("native child catalog and operations use the verified session directory, never the parent pane", async () => {
		const meta = {
			subagentOf: "opencode:ses_root",
			openCodeChildParent: "ses_root",
		};
		const child = agent({
			id: "opencode:ses_root/sub:ses_kid",
			harness: "opencode",
			sessionId: "ses_kid",
			cwd: "/workspace/child",
			meta,
		});
		let session = {
			id: "ses_kid",
			parentID: "ses_root",
			location: { directory: "/workspace/child" },
		};
		const posted: Array<[string, unknown]> = [];
		const q = "location%5Bdirectory%5D=%2Fworkspace%2Fchild";
		const opencode = async (
			m: string,
			path: string,
			body?: unknown,
		): Promise<ApiResult> => {
			if (m === "POST") {
				posted.push([path, body]);
				return ok();
			}
			if (path === "/api/session/ses_kid") return ok({ data: session });
			if (path === `/api/command?${q}`) return ok([{ name: "review" }]);
			if (path === `/api/skill?${q}`)
				return ok([{ name: "Check", id: "check" }]);
			throw Error(path);
		};
		const pane = async () => {
			throw Error("must never try parent terminal");
		};
		const r = rig({
			lookup: () => undefined,
			commandChild: async (id) => (id === child.id ? child : undefined),
			ports: { pane, opencode },
		});
		expect((await r.c.commands(child.id)).commands.map((c) => c.name)).toEqual([
			"review",
			"Check",
			"status",
		]);
		await run(r, child, "/review this", "ok");
		await run(r, child, "/Check selected", "ok");
		const prompt = qBody(
			'Use the OpenCode skill tool with id "check".\n\nselected',
		);
		expect(posted).toEqual([
			["/api/session/ses_kid/command", { name: "review", text: "this" }],
			["/api/session/ses_kid/prompt", prompt],
		]);
		await run(r, child, "/undo", "unsupported");
		for (const bad of [
			{ id: "ses_other" },
			{ parentID: "ses_other" },
			{ location: { directory: "/wrong" } },
		]) {
			const orig = session;
			session = { ...session, ...bad };
			await chkCmds(r, child.id, { commands: [], runnable: false });
			await run(r, child, "/review", "unsupported");
			session = orig;
		}
		expect(posted).toHaveLength(2);
	});

	test("headless status confirms the exact native session and reads only service activity", async () => {
		const target = aOf("opencode", "ses1");
		let active: unknown = {
			ses1: { type: "running" },
			sibling: { type: "running" },
		};
		let sessionId = "ses1";
		const oc = (m: string, p: string, b?: unknown) =>
			p === "/api/session/ses1"
				? ok({ id: sessionId, agent: "plan" })
				: p === "/api/session/active"
					? ok(active)
					: api({ agent: "plan" })(m, p, b);
		const r = rig({ agents: [target], opencode: oc });
		const status = async () =>
			(await r.c.commands(target.id)).commands.find((e) => e.name === "status");
		expect(await status()).toMatchObject({
			description: "Show the session’s OpenCode service status",
		});
		expect(await status()).not.toHaveProperty("dialog");
		const svc = (s: string) => ({
			result: "ok",
			detail: `${s} on the OpenCode service.\nAgent: plan`,
		});
		for (const [val, want] of [
			[active, svc("A turn is running")],
			[{ data: { sibling: { type: "running" } } }, svc("No active turn")],
			[null, { result: "failed" }],
		] as const) {
			active = val;
			await run(r, target, "/status", want);
		}
		sessionId = "sibling";
		expect(await status()).toMatchObject({ terminalOnly: true });
		await run(r, target, "/status", "unsupported");
		expect(r.opencodeCalls.every(({ method }) => method === "GET")).toBe(true);
	});

	test("folder guesses cannot run a command or switch a terminal or service mode", async () => {
		const a = aOf("opencode", "ses1", {
			registered: false,
			meta: { sessionFrom: "folder" },
		});
		const pane = makePane("opencode", ["build", "plan"]);
		const r = rig({ pane, opencode: api({ agent: "build" }), agents: [a] });
		await chkCmds(r, a.id, { commands: [], runnable: false });
		await chkModes(r, a.id, { modes: [], canSwitch: false });
		for (const cmd of ["/review", "/undo"]) await run(r, a, cmd, "unsupported");
		await set(r, a, "plan", "unsupported");
		expect(pane.keys).toEqual([]);
		expect(pane.submitted).toEqual([]);
		expect(r.opencodeCalls).toEqual([]);
	});

	test("no pane: the mode through its API, with the caveat", async () => {
		const state = { agent: "build" };
		const a = aOf("opencode", "ses1");
		const r = rig({ opencode: api(state), agents: [a] });
		await chkModes(r, a.id, {
			current: "build",
			live: true,
			canSwitch: true,
			note: expect.stringContaining("terminal"),
		});
		await set(r, a, "plan", okR("opencode-api", "plan"));
		expect(state.agent).toBe("plan");
	});

	test("in tmux: Shift+Tab, read back from the screen", () => {
		const a = aOf("opencode", "ses1");
		const r = rig({
			pane: makePane("opencode", ["build", "plan"]),
			opencode: api({ agent: "build" }),
			agents: [a],
		});
		return set(r, a, "plan", okR("tmux", "plan"));
	});

	test("two project catalogs run the selected workspace skill and disable terminal-only commands", async () => {
		const first = aOf("opencode", "ses1", { cwd: "/work/one & two" });
		const second = aOf("opencode", "ses2", { cwd: "/work/three" });
		const oc = (m: string, path: string) => {
			const url = new URL(path, "http://local");
			const cwd = url.searchParams.get("location[directory]");
			const id = cwd === first.cwd ? "first-review" : "second-review";
			return m === "GET" && url.pathname === "/api/skill" && cwd
				? ok({ data: [{ id, name: "Review changes" }] })
				: ok({ data: [] });
		};
		const r = rig({ agents: [first, second], opencode: oc });
		const has = (cat: { commands: unknown[] }, o: Record<string, unknown>) =>
			expect(cat.commands).toContainEqual(expect.objectContaining(o));
		for (const [target, name] of [
			[first, "first-review"],
			[second, "second-review"],
		] as const) {
			const cat = await r.c.commands(target.id);
			has(cat, { name, skill: true });
			has(cat, { name: "undo", terminalOnly: true });
			await run(r, target, `/${name} check`, "ok");
		}
		await run(r, second, "/first-review", "unsupported");
		const hasSkill = (id: string) =>
			expect.objectContaining({ skills: [{ id }] });
		expect(posts(r.opencodeCalls).map((c) => [c.path, c.body])).toEqual([
			["/api/session/ses1/prompt", hasSkill("first-review")],
			["/api/session/ses2/prompt", hasSkill("second-review")],
		]);
	});

	test("a workspace that finished loading supplies its new skills on the next lookup", async () => {
		const target = aOf("opencode", "ses1");
		let ready = false;
		const r = rig({
			agents: [target],
			opencode: (_m, p) =>
				ok({
					data:
						ready && p.startsWith("/api/skill")
							? [{ id: "fresh", name: "Fresh Skill" }]
							: [],
				}),
		});
		expect((await r.c.commands(target.id)).runnable).toBe(false);
		ready = true;
		expect((await r.c.commands(target.id)).commands).toContainEqual(
			expect.objectContaining({ name: "fresh", skill: true }),
		);
	});

	test("server commands and skills through the API; TUI commands typed", async () => {
		const pane = makePane("opencode", ["build", "plan"]);
		const a = aOf("opencode", "ses1");
		const r = rig({ pane, opencode: api({ agent: "build" }), agents: [a] });
		expect((await r.c.run(a, "/review HEAD~1")).via).toBe("opencode-api");
		expect((await r.c.run(a, "/gh open the PR")).via).toBe("opencode-api");
		expect((await r.c.run(a, "/undo")).via).toBe("tmux");
		expect(posts(r.opencodeCalls)).toEqual([
			{
				method: "POST",
				path: "/api/session/ses1/command",
				body: { name: "review", text: "HEAD~1" },
			},
			{
				method: "POST",
				path: "/api/session/ses1/prompt",
				body: qBody("open the PR", { skills: [{ id: "sk_1" }] }),
			},
		]);
		expect(pane.submitted).toEqual(["/undo"]);
	});
});

describe("pi and omp through the extension", () => {
	test.each(["pi", "omp"] as const)(
		"%s terminal commands preserve drafts and target only the parent pane",
		async (harness) => {
			const pane = makePane(harness, ["default"]);
			const a = aOf(harness);
			const r = rig({ agents: [a], pane });
			await run(r, a, "/compact", "ok");
			expect(pane.submitted).toEqual(["/compact"]);
			pane.input = "unsent";
			await run(r, a, "/compact", "busy");
			await run(
				r,
				{ ...a, meta: { subagentOf: "parent" } },
				"/compact",
				"unsupported",
			);
			expect(pane.input).toBe("unsent");
		},
	);

	test("an unavailable native catalog stays distinct from an empty session catalog", async () => {
		for (const harness of ["pi", "omp"]) {
			let avail = false;
			const r = extRig(harness, () =>
				avail ? { result: "ok", commands: [] } : { result: "unsupported" },
			);
			expect((await r.c.commands(r.a.id)).reason).toContain("did not provide");
			avail = true;
			expect((await r.c.commands(r.a.id)).reason).toContain("tmux");
		}
	});

	test("omp plan mode", async () => {
		let plan = false;
		const h = (req: Record<string, unknown>) => {
			if (req.kind === "mode.get")
				return { result: "ok", mode: plan ? "plan" : "default" };
			if (req.kind === "mode.set") {
				plan = req.mode === "plan";
				return { result: "ok", mode: plan ? "plan" : "default" };
			}
			return null;
		};
		const r = extRig("omp", h);
		await chkModes(r, r.a.id, { current: "default", canSwitch: true });
		await set(r, r.a, "plan", okR("extension", "plan"));
		expect(plan).toBe(true);
	});

	test("OMP Vibe uses a request that older extensions safely reject", async () => {
		let up = false;
		let mode = "default";
		const reqs: string[] = [];
		const h = (req: Record<string, unknown>) => {
			reqs.push(String(req.kind));
			if (req.kind === "mode.get")
				return {
					result: "ok",
					mode,
					...(up && { vibe: true }),
					...(mode === "goal" && { canSwitch: false }),
				};
			if (req.kind === "mode.vibe.set" && up) {
				mode = "vibe";
				return { result: "ok", mode };
			}
			return { result: "unsupported" };
		};
		const r = extRig("omp", h);
		const opts = async () =>
			(await r.c.modes(r.a.id)).modes.map(({ id }) => id);
		expect(await opts()).toEqual(["default", "plan"]);
		await set(r, r.a, "vibe", "unsupported");
		expect(reqs).toEqual(["mode.get", "mode.vibe.set"]);
		up = true;
		expect(await opts()).toEqual(["default", "plan", "vibe"]);
		await set(r, r.a, "vibe", { result: "ok", mode: "vibe" });
		mode = "goal";
		await chkModes(r, r.a.id, {
			current: "goal",
			live: true,
			canSwitch: false,
		});
	});

	test("pi: a command goes to the extension; its commands fill the menu", async () => {
		const lines: string[] = [];
		const item = <S extends string>(
			name: string,
			description: string,
			source: S,
			extra = {},
		) => ({ name, description, source, ...extra });
		const cmds = [
			item("skill:tidy", "Tidy", "skill", {
				path: "/w/.pi/skills/tidy/SKILL.md",
			}),
			item("deploy", "Ship it", "extension"),
			{ name: "bad name!", description: "x" },
		];
		const h = (req: Record<string, unknown>) => {
			if (req.kind === "command") {
				lines.push(String(req.line));
				return { result: "ok" };
			}
			return req.kind === "commands" ? { result: "ok", commands: cmds } : null;
		};
		const r = extRig("pi", h, "1", { cwd: "/w" });
		await run(r, r.a, "/skill:tidy src", okR("extension"));
		expect(lines).toEqual(["/skill:tidy src"]);
		const cat = await r.c.commands(r.a.id);
		expect(cat.runnable).toBe(true);
		const want = [
			item("skill:tidy", "Tidy", "project", { skill: true }),
			item("deploy", "Ship it", "user"),
		];
		expect(cat.commands.filter((x) => x.source !== "builtin")).toEqual(want);
	});

	test.each(["pi", "omp"])(
		"%s: a live setting replaces its terminal picker and reads back immediately",
		async (harness) => {
			let val = "a/model";
			const choices = ["a/model", "b/model"].map((v) => ({
				value: v,
				label: v,
			}));
			const h = (req: Record<string, unknown>) => {
				if (req.kind === "setting" && req.line === "/model b/model") {
					val = "b/model";
					return { result: "ok" };
				}
				return req.kind === "commands"
					? {
							result: "ok",
							commands: [
								{
									name: "model",
									source: "agent",
									currentArgument: val,
									argumentChoices: choices,
								},
							],
						}
					: null;
			};
			const r = extRig(harness, h, "settings");
			const menu = async () =>
				(await r.c.commands(r.a.id)).commands.filter((c) => c.name === "model");
			expect(await menu()).toMatchObject([
				{ currentArgument: "a/model", source: "agent" },
			]);
			await run(r, r.a, "/model b/model", okR("extension"));
			expect(await menu()).toMatchObject([{ currentArgument: "b/model" }]);
		},
	);

	test("no extension connected: unsupported, nothing waits", async () => {
		const r = extRig("omp", undefined, "2");
		await set(r, r.a, "plan", { result: "unsupported", via: "extension" });
		await chkModes(r, r.a.id, { canSwitch: false });
	});

	test("an answer from another agent is ignored; the asked agent's counts", async () => {
		const pending: Array<Record<string, unknown>> = [];
		// The extension hears the request but does not answer on its own.
		const r = extRig(
			"omp",
			(req) => {
				pending.push(req);
				return null;
			},
			"asked",
		);
		const read = r.c.modes(r.a.id);
		await Promise.resolve();
		const requestId = pending[0]!.requestId;
		expect(typeof requestId).toBe("string");
		const ans = (id: string, mode: string) =>
			r.c.answer(id, { requestId, result: "ok", mode });
		// Another agent answering with the real id: refused, still pending.
		expect(ans("omp:intruder", "plan")).toEqual({ ok: false });
		let settled = false;
		void read.then(() => {
			settled = true;
		});
		await new Promise((res) => setTimeout(res, 10));
		expect(settled).toBe(false);
		// The asked agent's answer resolves it.
		expect(ans(r.a.id, "default")).toEqual({ ok: true });
		expect(await read).toMatchObject({ current: "default", canSwitch: true });
	});
});

describe("the / menu", () => {
	test("Claude: built-ins, project and user commands and skills, enabled plugins", async () => {
		const home = join(dir, "home-claude");
		const proj = join(dir, "proj");
		const plug = join(home, ".claude/plugins/cache/m/gh/1.0.0");
		const fm = (n: string, d: string, x = "") =>
			`---\nname: ${n}\ndescription: ${d}\n${x}---\n`;
		const p = (rel: string, t: string) => mkFile(join(proj, rel), t);
		const h = (rel: string, t: string) => mkFile(join(home, rel), t);
		const g = (rel: string, t: string) => mkFile(join(plug, rel), t);
		fs.mkdirSync(join(proj, ".git"), { recursive: true });
		p(
			".claude/commands/ship.md",
			"---\ndescription: Ship it\nargument-hint: <version>\n---\nbody",
		);
		p(".claude/skills/local-skill/SKILL.md", fm("local-skill", "Local"));
		h(".claude/commands/standup.md", "Write my standup\n");
		h(".claude/skills/mine/SKILL.md", fm("mine", "Mine"));
		h(
			".claude/skills/hidden/SKILL.md",
			fm("hidden", "x", "user-invocable: false\n"),
		);
		g("skills/review/SKILL.md", fm("review", "Review a PR"));
		g("commands/open-pr.md", "---\ndescription: Open a PR\n---\n");
		const cfg = {
			enabledPlugins: { "broken@m": true, "gh@m": true, "off@m": false },
		};
		h(".claude/settings.json", JSON.stringify(cfg));
		const plugins = {
			"broken@m": {},
			"gh@m": [null, { scope: "user", installPath: plug }],
		};
		h(
			".claude/plugins/installed_plugins.json",
			JSON.stringify({ padding: "x".repeat(70 * 1024), plugins }),
		);
		const cat = await rig({
			pane: claudePane(),
			home,
			version: "2.1.330",
		}).c.commands("claude:s1");
		expect(cat).toMatchObject({ runnable: true, harness: "claude" });
		expect(cat.stale).toBeUndefined();
		const names = cat.commands.map((c) => `${c.source}:${c.name}`);
		for (const w of "builtin:compact,project:ship,project:local-skill,user:standup,user:mine,plugin:gh:review,plugin:gh:open-pr".split(
			",",
		))
			expect(names).toContain(w);
		expect(names).not.toContain("user:hidden");
		const by = (n: string) => cat.commands.find((c) => c.name === n);
		expect(by("ship")).toEqual({
			name: "ship",
			description: "Ship it",
			source: "project",
			args: "<version>",
		});
		expect(by("standup")?.description).toBe("Write my standup");
		expect(by("config")?.dialog).toBe(true);
	});

	test("an installed CLI newer than the built-in list is flagged", async () => {
		expect(
			(
				await rig({ pane: claudePane(), version: "2.2.0" }).c.commands(
					"claude:s1",
				)
			).stale,
		).toBe(true);
	});

	test("qualified native catalogs distinguish terminal dialogs, skills and commands", () => {
		const [claude, codex, omp, agy] = [
			builtinsFor("claude", "2.1.332")!,
			builtinsFor("codex", "codex-cli 0.172.0")!,
			builtinsFor("omp", "19.1.1")!,
			builtinsFor("antigravity", "1.5.25")!,
		];
		expect(claude.commands.map((c) => c.name)).toContain("list-agents");
		for (const cat of [claude, codex, omp, agy]) {
			expect(cat.stale).toBe(false);
			const names = cat.commands.map((c) => c.name);
			expect(new Set(names).size).toBe(names.length);
		}
		const by = (cat: typeof claude, n: string) =>
			cat.commands.find((c) => c.name === n);
		const codexNames = codex.commands.map((c) => c.name);
		expect(codexNames).toEqual(
			expect.arrayContaining(["stop", "config", "subagents", "keymap"]),
		);
		expect(codexNames).not.toContain("test-approval");
		expect(by(omp, "model")).toMatchObject({ dialog: true });
		expect(by(omp, "model")?.args).toBeUndefined();
		expect(by(omp, "switch")?.args).toBe("[model]");
		expect(by(agy, "compact")).toMatchObject({
			terminalOnly: true,
			args: "[message]",
		});
		expect(by(agy, "usage")?.terminalOnly).toBeUndefined();
		expect(agy.commands.some((c) => c.name === "swarm")).toBe(true);
		expect(builtinsFor("antigravity", "1.5.26")?.stale).toBe(true);
	});

	test("not runnable: the reason travels with the list", async () => {
		const cat = await rig().c.commands("claude:s1");
		expect(cat.runnable).toBe(false);
		expect(cat.reason).toContain("tmux");
		expect(cat.commands.length).toBeGreaterThan(10);
	});
});

test("mode pickers follow the write path for busy sessions, terminal drafts and dialogs", async () => {
	for (const harness of ["codex", "omp"] as const) {
		const a = aOf(harness, "test", { status: "busy" });
		const r = rig({
			agents: [a],
			codexReady: true,
			extension: () => ({ result: "ok", mode: "default", vibe: true }),
		});
		await chkModes(r, a.id, {
			canSwitch: false,
			reason: expect.stringContaining("idle"),
		});
		await set(r, a, "plan", "busy");
	}
	for (const harness of ["codex", "opencode", "claude"] as const) {
		const a = aOf(harness, "test");
		const pane = makePane(harness, ["default", "plan"]);
		pane.type("unfinished input");
		const r = rig({
			agents: [a],
			pane,
			codexReady: true,
			opencode: () => ({ ok: true, body: { agent: "build" } }),
		});
		await chkModes(r, a.id, { canSwitch: false });
		pane.dialog = true;
		await chkModes(r, a.id, { canSwitch: false });
	}
});
