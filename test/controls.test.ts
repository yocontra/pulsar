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
type PaneH = "claude" | "codex" | "opencode" | "pi" | "omp";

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
	if (m === "collaborationMode/list")
		return {
			data: [
				{ name: "Plan", mode: "plan", model: null, reasoning_effort: "medium" },
				{
					name: "Default",
					mode: "default",
					model: null,
					reasoning_effort: null,
				},
			],
		};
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

describe("parsing & pane ownership", () => {
	test("parseCommand, claudePath, frontmatter & ownsPane", () => {
		expect(ctrl.parseCommand("/compact")).toEqual({
			name: "compact",
			args: "",
		});
		expect(ctrl.parseCommand("/gh:review 123 --fast")).toEqual({
			name: "gh:review",
			args: "123 --fast",
		});
		for (const b of [
			"compact",
			"/ compact",
			"/compact\nrm -rf /",
			"/x \x1b[A",
			`/x ${"a".repeat(5000)}`,
		])
			expect(ctrl.parseCommand(b)).toBeNull();

		expect(ctrl.claudePath("default", "plan")).toEqual(["acceptEdits"]);
		expect(ctrl.claudePath("plan", "default")).toEqual([
			"bypassPermissions",
			"auto",
		]);
		expect(ctrl.claudePath("auto", "default")).toEqual([]);

		expect(
			frontmatter(
				'---\nname: gh\ndescription: >\n  Reviews PRs\n  and pushes.\nargument-hint: "<pr>"\nuser-invocable: false\n---\nbody',
			),
		).toEqual({
			name: "gh",
			description: "Reviews PRs and pushes.",
			"argument-hint": "<pr>",
			"user-invocable": "false",
		});
		expect(frontmatter("no front matter")).toEqual({});

		const tree: Record<number, [number, string]> = {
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
		for (const [pid, panePid, want] of [
			[30, 20, true],
			[50, 20, false],
			[61, 20, true],
			[30, 99, false],
		] as const)
			expect(ctrl.ownsPane(pid, panePid, proc, hOf)).toBe(want);
	});

	test("recorded mode parsing handles long output, incremental writes, renames & sidechains", async () => {
		const cFile = join(dir, "codex-mode.jsonl");
		const ln = (type: string, payload: unknown) =>
			JSON.stringify({ type, payload });
		const row = (m: string) =>
			ln("turn_context", { collaboration_mode: { mode: m } });
		const init = [
			row("plan"),
			ln("response_item", {
				collaboration_mode: { mode: "default" },
				output: "x".repeat(5 * 1024 * 1024),
			}),
			" ".repeat(256 * 1024 - 4),
			row("default").replace('"turn_context"', '"response_item"'),
			ln("turn_context", { output: row("default") }),
			"",
		].join("\n");
		const step = async (fn: () => void, want: string | null) => {
			fn();
			expect(await readRecordedMode("codex", cFile, "codex-id")).toBe(want);
		};
		await step(() => fs.writeFileSync(cFile, init), "plan");
		await step(() => fs.appendFileSync(cFile, row("default")), "plan");
		await step(() => fs.appendFileSync(cFile, "\n"), "default");
		await step(() => fs.writeFileSync(cFile, `${row("plan")}\n`), "plan");
		await step(() => fs.writeFileSync(cFile, `${row("none")}\n`), null);
		await step(() => {
			fs.writeFileSync(`${cFile}.new`, `${row("plan")}\n`);
			fs.renameSync(`${cFile}.new`, cFile);
		}, "plan");

		const clFile = join(dir, "claude-mode.jsonl");
		const r = (t: string, s: string, m: string, sc?: boolean) =>
			JSON.stringify({
				type: t,
				sessionId: s,
				permissionMode: m,
				isSidechain: sc,
			});
		fs.writeFileSync(
			clFile,
			[
				r("permission-mode", "own", "acceptEdits"),
				r("permission-mode", "other", "default"),
				r("user", "own", "plan", true),
				r("tool_result", "own", "plan", false),
				JSON.stringify({
					type: "user",
					sessionId: "own",
					isSidechain: false,
					payload: { permissionMode: "plan" },
				}),
				"",
			].join("\n"),
		);
		expect(await readRecordedMode("claude", clFile, "own")).toBe("acceptEdits");
		fs.appendFileSync(clFile, `${r("user", "own", "plan", false)}\n`);
		expect(await readRecordedMode("claude", clFile, "own")).toBe("plan");
		expect(await readRecordedMode("claude", clFile, "other")).toBe("default");
		expect(await readRecordedMode("pi", clFile, "own")).toBeNull();
	});
});

describe("Claude Code modes & terminal slash commands", () => {
	test("Claude modes read live footer, fallback log, switch via Shift+Tab & guard mid-turn/drafts/dialogs", async () => {
		const m = await rig({ pane: claudePane("plan") }).c.modes("claude:s1");
		expect(m).toMatchObject({ current: "plan", live: true, canSwitch: true });
		expect(m.modes.map((x) => x.id)).toEqual(FULL_CYCLE);
		await chkModes(rig({ loggedMode: "acceptEdits" }), "claude:s1", {
			current: "acceptEdits",
			live: false,
			canSwitch: false,
			reason: expect.stringContaining("tmux"),
		});

		const cases: [string, string, Want, string[]?, string[]?, boolean?][] = [
			["default", "plan", okR("tmux", "plan"), ["BTab", "BTab"]],
			["auto", "auto", "ok", []],
			[
				"default",
				"bypassPermissions",
				{
					result: "unsupported",
					detail: expect.stringContaining("not available"),
					mode: "default",
				},
				["BTab", "BTab", "BTab", "BTab"],
			],
			["dontAsk", "default", "busy", [], ["dontAsk", "default"], true],
			["default", "plan", "ok", undefined, CLAUDE_CYCLE, true],
			["default", "build", "unsupported"],
			["plan", "default", "busy", [], CLAUDE_CYCLE, true],
			["plan", "default", { result: "ok", mode: "default" }],
		];
		for (const [s, t, want, k, cycle = CLAUDE_CYCLE, busy = false] of cases) {
			const pane = claudePane(s, cycle);
			await set(rig({ pane }), agent(busy ? { status: "busy" } : {}), t, want);
			if (k) expect(pane.keys).toEqual(k);
		}
		for (const [from, to] of [
			["plan", "bypassPermissions"],
			["acceptEdits", "bypassPermissions"],
			["bypassPermissions", "auto"],
			["default", "auto"],
		] as const) {
			const pane = claudePane(from, FULL_CYCLE);
			await set(rig({ pane }), agent({ status: "busy" }), to, "busy");
			expect(pane.keys).toEqual([]);
		}
		const p = claudePane("default");
		p.input = "half a thought";
		await set(rig({ pane: p }), agent(), "plan", "busy");
		p.input = "";
		p.dialog = true;
		await set(rig({ pane: p }), agent(), "plan", "blocked");
		expect(p.keys).toEqual([]);
	});

	test("slash commands type into clean prompt, handle lag/abort & guard drafts/dialogs/bad lines", async () => {
		const pane = claudePane();
		await run(rig({ pane }), agent(), "/compact keep notes", okR("tmux"));
		expect(pane.keys).toEqual(["text:/compact keep notes", "Enter"]);
		expect(pane.submitted).toEqual(["/compact keep notes"]);

		const slow = claudePane();
		slow.lag = 3;
		await run(rig({ pane: slow }), agent(), "/recap", "ok");
		expect(slow.submitted).toEqual(["/recap"]);

		const stuck = claudePane();
		stuck.lag = 1000;
		await run(rig({ pane: stuck }), agent(), "/recap", {
			result: "failed",
			detail: expect.stringContaining("taken back"),
		});
		expect(stuck.keys).not.toContain("Enter");
		expect(stuck.keys.filter((k) => k === "BSpace")).toHaveLength(
			"/recap".length,
		);

		for (const [lines, want, p, a] of [
			[
				["/compact"],
				"busy",
				Object.assign(claudePane(), { input: "my draft" }),
				agent(),
			],
			[
				["/compact"],
				"blocked",
				Object.assign(claudePane(), { dialog: true }),
				agent(),
			],
			[
				["/compact\n!rm -rf ~", "hello", "/x\x1b[A"],
				"failed",
				claudePane(),
				agent(),
			],
			[
				["/compact"],
				{ result: "unsupported", detail: expect.stringContaining("tmux") },
				null,
				agent(),
			],
			[["/help"], "unsupported", claudePane(), aOf("cursor")],
		] as [string[], Want, FakePane | null, Agent][]) {
			const r = rig({ pane: p, agents: [a] });
			for (const l of lines) await run(r, a, l, want);
			if (p) expect(p.keys).toEqual([]);
		}
	});
});

describe("Codex, OpenCode, pi & omp", () => {
	const effortOf = (calls: Array<[string, unknown]>) =>
		(
			calls.find(([m]) => m === "thread/settings/update")![1] as {
				collaborationMode: { settings: { reasoning_effort: string } };
			}
		).collaborationMode.settings.reasoning_effort;

	test("Codex switches via app-server or tmux, guards busy & formats skills as $name", async () => {
		const a = aOf("codex", "t1");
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
		expect(r.codexCalls).toEqual([
			["thread/read", { threadId: "t1" }],
			["collaborationMode/list", {}],
			["config/read", { cwd: a.cwd }],
			[
				"thread/settings/update",
				{
					threadId: "t1",
					collaborationMode: {
						mode: "plan",
						settings: {
							model: "gpt-6",
							reasoning_effort: "xhigh",
							developer_instructions: null,
						},
					},
				},
			],
		]);
		r.codexCalls.length = 0;
		await set(r, a, "default");
		expect(effortOf(r.codexCalls)).toBe("high");

		const rDef = rig({ codexReady: true, agents: [a] });
		await set(rDef, a, "plan");
		expect(effortOf(rDef.codexCalls)).toBe("medium");

		for (const codexReady of [true, false]) {
			const pane = makePane("codex", ["default", "plan"]);
			const rt = rig({ pane, codexReady, agents: [a] });
			await set(rt, a, "plan", okR("tmux", "plan"));
			if (codexReady) expect(rt.codexCalls).toEqual([]);
			expect(pane.keys).toEqual(["BTab"]);
		}

		const busyR = rig({
			pane: makePane("codex", ["default", "plan"]),
			codexReady: true,
			agents: [aOf("codex", "t1", { status: "busy" })],
		});
		await set(busyR, aOf("codex", "t1", { status: "busy" }), "plan", "busy");
		expect(busyR.codexCalls).toEqual([]);

		const home = join(dir, "codex-home");
		mkFile(
			join(home, ".codex/skills/lint-fix/SKILL.md"),
			"---\nname: lint-fix\ndescription: Fix lint\n---\n",
		);
		const pane = makePane("codex", ["default", "plan"]);
		const rSk = rig({ pane, home, agents: [a] });
		await run(rSk, a, "/lint-fix src/", "ok");
		await run(rSk, a, "/compact", "ok");
		expect(pane.submitted).toEqual(["$lint-fix src/", "/compact"]);
	});

	const ok = (body: unknown = null): ApiResult => ({ ok: true, body });
	const ocApi =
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

	test("OpenCode native child verifies directory & never touches parent pane", async () => {
		const child = agent({
			id: "opencode:ses_root/sub:ses_kid",
			harness: "opencode",
			sessionId: "ses_kid",
			cwd: "/workspace/child",
			meta: {
				subagentOf: "opencode:ses_root",
				openCodeChildParent: "ses_root",
			},
		});
		let session = {
			id: "ses_kid",
			parentID: "ses_root",
			location: { directory: "/workspace/child" },
		};
		const posted: Array<[string, unknown]> = [];
		const q = "location%5Bdirectory%5D=%2Fworkspace%2Fchild";
		const r = rig({
			lookup: () => undefined,
			commandChild: async (id) => (id === child.id ? child : undefined),
			ports: {
				pane: async () => {
					throw Error("must never try parent terminal");
				},
				opencode: async (m, path, body) => {
					if (m === "POST") {
						posted.push([path, body]);
						return ok();
					}
					if (path === "/api/session/ses_kid") return ok({ data: session });
					if (path === `/api/command?${q}`) return ok([{ name: "review" }]);
					if (path === `/api/skill?${q}`)
						return ok([{ name: "Check", id: "check" }]);
					throw Error(path);
				},
			},
		});
		expect((await r.c.commands(child.id)).commands.map((c) => c.name)).toEqual([
			"review",
			"Check",
			"status",
		]);
		await run(r, child, "/review this", "ok");
		await run(r, child, "/Check selected", "ok");
		expect(posted).toEqual([
			["/api/session/ses_kid/command", { name: "review", text: "this" }],
			[
				"/api/session/ses_kid/prompt",
				qBody('Use the OpenCode skill tool with id "check".\n\nselected'),
			],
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

	test("OpenCode status, folder-guess guard, modes, multi-workspace skills & API vs TUI commands", async () => {
		const target = aOf("opencode", "ses1");
		let active: unknown = {
			ses1: { type: "running" },
			sibling: { type: "running" },
		};
		let sessionId = "ses1";
		const rStat = rig({
			agents: [target],
			opencode: (m, p, b) =>
				p === "/api/session/ses1"
					? ok({ id: sessionId, agent: "plan" })
					: p === "/api/session/active"
						? ok(active)
						: ocApi({ agent: "plan" })(m, p, b),
		});
		const stCmd = async () =>
			(await rStat.c.commands(target.id)).commands.find(
				(e) => e.name === "status",
			);
		expect(await stCmd()).toMatchObject({
			description: "Show the session’s OpenCode service status",
		});
		expect(await stCmd()).not.toHaveProperty("dialog");
		for (const [val, want] of [
			[
				active,
				{
					result: "ok",
					detail: "A turn is running on the OpenCode service.\nAgent: plan",
				},
			],
			[
				{ data: { sibling: { type: "running" } } },
				{
					result: "ok",
					detail: "No active turn on the OpenCode service.\nAgent: plan",
				},
			],
			[null, { result: "failed" }],
		] as const) {
			active = val;
			await run(rStat, target, "/status", want);
		}
		sessionId = "sibling";
		expect(await stCmd()).toMatchObject({ terminalOnly: true });
		await run(rStat, target, "/status", "unsupported");
		expect(rStat.opencodeCalls.every(({ method }) => method === "GET")).toBe(
			true,
		);

		const guess = aOf("opencode", "ses1", {
			registered: false,
			meta: { sessionFrom: "folder" },
		});
		const gPane = makePane("opencode", ["build", "plan"]);
		const rGuess = rig({
			pane: gPane,
			opencode: ocApi({ agent: "build" }),
			agents: [guess],
		});
		await chkCmds(rGuess, guess.id, { commands: [], runnable: false });
		await chkModes(rGuess, guess.id, { modes: [], canSwitch: false });
		await run(rGuess, guess, "/review", "unsupported");
		await set(rGuess, guess, "plan", "unsupported");
		expect(gPane.keys).toEqual([]);
		expect(rGuess.opencodeCalls).toEqual([]);

		const state = { agent: "build" };
		const rApi = rig({ opencode: ocApi(state), agents: [target] });
		await chkModes(rApi, target.id, {
			current: "build",
			live: true,
			canSwitch: true,
			note: expect.stringContaining("terminal"),
		});
		await set(rApi, target, "plan", okR("opencode-api", "plan"));
		expect(state.agent).toBe("plan");
		await set(
			rig({
				pane: makePane("opencode", ["build", "plan"]),
				opencode: ocApi({ agent: "build" }),
				agents: [target],
			}),
			target,
			"plan",
			okR("tmux", "plan"),
		);

		const first = aOf("opencode", "ses1", { cwd: "/work/one & two" });
		const second = aOf("opencode", "ses2", { cwd: "/work/three" });
		let ready = false;
		const rWs = rig({
			agents: [first, second],
			opencode: (m, path) => {
				const url = new URL(path, "http://local");
				const cwd = url.searchParams.get("location[directory]");
				if (m === "GET" && url.pathname === "/api/skill" && cwd) {
					const id = cwd === first.cwd ? "first-review" : "second-review";
					return ok({ data: ready ? [{ id, name: "Review changes" }] : [] });
				}
				return ok({ data: [] });
			},
		});
		expect((await rWs.c.commands(first.id)).runnable).toBe(false);
		ready = true;
		for (const [t, name] of [
			[first, "first-review"],
			[second, "second-review"],
		] as const) {
			const cat = await rWs.c.commands(t.id);
			expect(cat.commands).toContainEqual(
				expect.objectContaining({ name, skill: true }),
			);
			expect(cat.commands).toContainEqual(
				expect.objectContaining({ name: "undo", terminalOnly: true }),
			);
			await run(rWs, t, `/${name} check`, "ok");
		}
		await run(rWs, second, "/first-review", "unsupported");
		expect(posts(rWs.opencodeCalls).map((c) => [c.path, c.body])).toEqual([
			[
				"/api/session/ses1/prompt",
				expect.objectContaining({ skills: [{ id: "first-review" }] }),
			],
			[
				"/api/session/ses2/prompt",
				expect.objectContaining({ skills: [{ id: "second-review" }] }),
			],
		]);

		const tPane = makePane("opencode", ["build", "plan"]);
		const rCmd = rig({
			pane: tPane,
			opencode: ocApi({ agent: "build" }),
			agents: [target],
		});
		expect((await rCmd.c.run(target, "/review HEAD~1")).via).toBe(
			"opencode-api",
		);
		expect((await rCmd.c.run(target, "/gh open the PR")).via).toBe(
			"opencode-api",
		);
		expect((await rCmd.c.run(target, "/undo")).via).toBe("tmux");
		expect(posts(rCmd.opencodeCalls)).toEqual([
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
		expect(tPane.submitted).toEqual(["/undo"]);
	});

	test("pi & omp: terminal drafts, parent-only pane, vibe mode, catalogs, live settings & answer auth", async () => {
		for (const harness of ["pi", "omp"] as const) {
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

			let avail = false;
			const rc = extRig(harness, () =>
				avail ? { result: "ok", commands: [] } : { result: "unsupported" },
			);
			expect((await rc.c.commands(rc.a.id)).reason).toContain(
				"did not provide",
			);
			avail = true;
			expect((await rc.c.commands(rc.a.id)).reason).toContain("tmux");

			let val = "a/model";
			const rs = extRig(
				harness,
				(req) => {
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
										argumentChoices: ["a/model", "b/model"].map((v) => ({
											value: v,
											label: v,
										})),
									},
								],
							}
						: null;
				},
				"settings",
			);
			await run(rs, rs.a, "/model b/model", okR("extension"));
			expect(
				(await rs.c.commands(rs.a.id)).commands.find((c) => c.name === "model")
					?.currentArgument,
			).toBe("b/model");
		}

		let up = false,
			mode = "default";
		const reqs: string[] = [];
		const rVibe = extRig("omp", (req) => {
			reqs.push(String(req.kind));
			if (req.kind === "mode.get")
				return {
					result: "ok",
					mode,
					...(up && { vibe: true }),
					...(mode === "goal" && { canSwitch: false }),
				};
			if (req.kind === "mode.set") {
				mode = String(req.mode);
				return { result: "ok", mode };
			}
			if (req.kind === "mode.vibe.set" && up) {
				mode = "vibe";
				return { result: "ok", mode };
			}
			return { result: "unsupported" };
		});
		const opts = async () =>
			(await rVibe.c.modes(rVibe.a.id)).modes.map((m) => m.id);
		expect(await opts()).toEqual(["default", "plan"]);
		await set(rVibe, rVibe.a, "vibe", "unsupported");
		expect(reqs).toEqual(["mode.get", "mode.vibe.set"]);
		up = true;
		expect(await opts()).toEqual(["default", "plan", "vibe"]);
		await set(rVibe, rVibe.a, "vibe", { result: "ok", mode: "vibe" });
		await set(rVibe, rVibe.a, "plan", okR("extension", "plan"));
		mode = "goal";
		await chkModes(rVibe, rVibe.a.id, {
			current: "goal",
			live: true,
			canSwitch: false,
		});

		const lines: string[] = [];
		const rPi = extRig(
			"pi",
			(req) => {
				if (req.kind === "command") {
					lines.push(String(req.line));
					return { result: "ok" };
				}
				return req.kind === "commands"
					? {
							result: "ok",
							commands: [
								{
									name: "skill:tidy",
									description: "Tidy",
									source: "skill",
									path: "/w/.pi/skills/tidy/SKILL.md",
								},
								{ name: "deploy", description: "Ship it", source: "extension" },
								{ name: "bad name!", description: "x" },
							],
						}
					: null;
			},
			"1",
			{ cwd: "/w" },
		);
		await run(rPi, rPi.a, "/skill:tidy src", okR("extension"));
		expect(lines).toEqual(["/skill:tidy src"]);
		expect(
			(await rPi.c.commands(rPi.a.id)).commands.filter(
				(x) => x.source !== "builtin",
			),
		).toEqual([
			{
				name: "skill:tidy",
				description: "Tidy",
				source: "project",
				skill: true,
			},
			{ name: "deploy", description: "Ship it", source: "user" },
		]);

		const rOff = extRig("omp", undefined, "2");
		await set(rOff, rOff.a, "plan", {
			result: "unsupported",
			via: "extension",
		});
		await chkModes(rOff, rOff.a.id, { canSwitch: false });

		const pending: Array<Record<string, unknown>> = [];
		const rAuth = extRig(
			"omp",
			(req) => {
				pending.push(req);
				return null;
			},
			"asked",
		);
		const read = rAuth.c.modes(rAuth.a.id);
		await Promise.resolve();
		const requestId = pending[0]!.requestId;
		expect(
			rAuth.c.answer("omp:intruder", { requestId, result: "ok", mode: "plan" }),
		).toEqual({
			ok: false,
		});
		expect(
			rAuth.c.answer(rAuth.a.id, { requestId, result: "ok", mode: "default" }),
		).toEqual({
			ok: true,
		});
		expect(await read).toMatchObject({ current: "default", canSwitch: true });
	});
});

describe("the / menu & picker guards", () => {
	test("Claude project/user/plugin catalog, stale detection & built-in harness tables", async () => {
		const home = join(dir, "home-claude"),
			proj = join(dir, "proj"),
			plug = join(home, ".claude/plugins/cache/m/gh/1.0.0");
		const fm = (n: string, d: string, x = "") =>
			`---\nname: ${n}\ndescription: ${d}\n${x}---\n`;
		fs.mkdirSync(join(proj, ".git"), { recursive: true });
		mkFile(
			join(proj, ".claude/commands/ship.md"),
			"---\ndescription: Ship it\nargument-hint: <version>\n---\nbody",
		);
		mkFile(
			join(proj, ".claude/skills/local-skill/SKILL.md"),
			fm("local-skill", "Local"),
		);
		mkFile(join(home, ".claude/commands/standup.md"), "Write my standup\n");
		mkFile(join(home, ".claude/skills/mine/SKILL.md"), fm("mine", "Mine"));
		mkFile(
			join(home, ".claude/skills/hidden/SKILL.md"),
			fm("hidden", "x", "user-invocable: false\n"),
		);
		mkFile(join(plug, "skills/review/SKILL.md"), fm("review", "Review a PR"));
		mkFile(
			join(plug, "commands/open-pr.md"),
			"---\ndescription: Open a PR\n---\n",
		);
		mkFile(
			join(home, ".claude/settings.json"),
			JSON.stringify({
				enabledPlugins: { "broken@m": true, "gh@m": true, "off@m": false },
			}),
		);
		mkFile(
			join(home, ".claude/plugins/installed_plugins.json"),
			JSON.stringify({
				padding: "x".repeat(70 * 1024),
				plugins: {
					"broken@m": {},
					"gh@m": [null, { scope: "user", installPath: plug }],
				},
			}),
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
		expect(cat.commands.find((c) => c.name === "ship")).toEqual({
			name: "ship",
			description: "Ship it",
			source: "project",
			args: "<version>",
		});
		expect(cat.commands.find((c) => c.name === "standup")?.description).toBe(
			"Write my standup",
		);
		expect(cat.commands.find((c) => c.name === "config")?.dialog).toBe(true);
		expect(
			(
				await rig({ pane: claudePane(), version: "2.2.0" }).c.commands(
					"claude:s1",
				)
			).stale,
		).toBe(true);

		const [claude, codex, omp, agy] = [
			builtinsFor("claude", "2.1.332")!,
			builtinsFor("codex", "codex-cli 0.172.0")!,
			builtinsFor("omp", "19.1.1")!,
			builtinsFor("antigravity", "1.5.25")!,
		];
		expect(claude.commands.map((c) => c.name)).toContain("list-agents");
		for (const c of [claude, codex, omp, agy]) {
			expect(c.stale).toBe(false);
			expect(new Set(c.commands.map((x) => x.name)).size).toBe(
				c.commands.length,
			);
		}
		expect(codex.commands.map((c) => c.name)).toEqual(
			expect.arrayContaining(["stop", "config", "subagents", "keymap"]),
		);
		expect(codex.commands.map((c) => c.name)).not.toContain("test-approval");
		expect(omp.commands.find((c) => c.name === "model")).toMatchObject({
			dialog: true,
		});
		expect(omp.commands.find((c) => c.name === "model")?.args).toBeUndefined();
		expect(omp.commands.find((c) => c.name === "switch")?.args).toBe("[model]");
		expect(agy.commands.find((c) => c.name === "compact")).toMatchObject({
			terminalOnly: true,
			args: "[message]",
		});
		expect(
			agy.commands.find((c) => c.name === "usage")?.terminalOnly,
		).toBeUndefined();
		expect(agy.commands.some((c) => c.name === "swarm")).toBe(true);
		expect(builtinsFor("antigravity", "1.5.26")?.stale).toBe(true);

		const notRun = await rig().c.commands("claude:s1");
		expect(notRun.runnable).toBe(false);
		expect(notRun.reason).toContain("tmux");
		expect(notRun.commands.length).toBeGreaterThan(10);
	});

	test("mode pickers follow write path for busy sessions, terminal drafts and dialogs", async () => {
		for (const h of ["codex", "omp"] as const) {
			const a = aOf(h, "test", { status: "busy" });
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
		for (const h of ["codex", "opencode", "claude"] as const) {
			const a = aOf(h, "test"),
				pane = makePane(h, ["default", "plan"]);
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
});
