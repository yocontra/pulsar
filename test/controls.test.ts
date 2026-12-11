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

const aOf = (h: string, sid = "s1", over: Partial<Agent> = {}): Agent => ({
	id: `${h}:${sid}`,
	name: "a",
	harness: h,
	sessionId: sid,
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
};
type PaneH = "claude" | "codex" | "opencode" | "pi" | "omp";

function makePane(h: PaneH, cycle: string[], mode = cycle[0]!) {
	let pend: string | null = null;
	const p = {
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
			return {
				pi: `${RULE}\n${p.input}\n${RULE}\n/tmp/x\n0.0%/66k (auto)    test`,
				omp: `π > test ▶───\n╰─ ${p.input}`,
				claude: `${RULE}\n\x1b[39m❯ ${p.input || dim('Try "fix lint errors"')}\n${RULE}\n  ${FOOTER[p.mode] ?? "?"}\n`,
				codex: `\x1b[1m›\x1b[0m ${p.input || dim("Ask Codex to do anything")}\n\n  GPT high · /tmp/x\n  ? for shortcuts   ${p.mode === "plan" ? "Plan mode (⇧tab to cycle)" : ""}\n`,
				opencode: `┃\n┃  ${p.input || "\x1b[38;2;128;128;128mAsk anything…"}\n┃\n┃  ${p.mode === "plan" ? "Plan" : "Build"} · Model\n/tmp/x   shift+tab agents  ctrl+p commands\n`,
			}[h];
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
const noOc: ApiResult = { ok: false, status: 404, error: "404" };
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
function rig(opts: RigOpts = {}) {
	const pane = opts.pane ?? null;
	const codexCalls: Array<[string, unknown]> = [];
	const agents = opts.agents ?? [aOf("claude")];
	let c: ctrl.Controls;
	const ext = opts.extension
		? ({
				emit: (ev: string, d: unknown) => {
					if (ev !== "control") return;
					const req = d as Record<string, unknown>;
					const ans = opts.extension!(req);
					if (ans)
						queueMicrotask(() =>
							c.answer(agents[0]!.id, { requestId: req.requestId, ...ans }),
						);
				},
			} as Caller)
		: undefined;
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
				return calls.map(([m, p]) => {
					if (m === "thread/read")
						return {
							thread: {
								id: "t",
								model: opts.codex?.model ?? "gpt-x",
								...(opts.codex?.effort && {
									reasoningEffort: opts.codex.effort,
								}),
							},
						};
					if (m === "config/read") return { config: opts.codex?.config ?? {} };
					if (m === "collaborationMode/list")
						return {
							data: [
								{
									name: "Plan",
									mode: "plan",
									model: null,
									reasoning_effort: "medium",
								},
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
				});
			},
			opencode: async (m, path, body) => opts.opencode?.(m, path, body) ?? noOc,
			recordedMode: async () => opts.loggedMode ?? null,
			...opts.ports,
		},
	});
	return { c, pane, codexCalls };
}
type Want = ControlOutcome | Record<string, unknown>;
async function act(p: Promise<{ result: ControlOutcome }>, want: Want) {
	const r = await p;
	if (typeof want === "string") expect(r.result).toBe(want);
	else expect(r).toMatchObject(want);
}

describe("controls", () => {
	test("parseCommand, claudePath, frontmatter, ownsPane & readRecordedMode", async () => {
		expect(ctrl.parseCommand("/gh:review 123 --fast")).toEqual({
			name: "gh:review",
			args: "123 --fast",
		});
		for (const b of ["compact", "/compact\nrm", "/x \x1b[A"])
			expect(ctrl.parseCommand(b)).toBeNull();
		expect([
			ctrl.claudePath("default", "plan"),
			ctrl.claudePath("plan", "default"),
		]).toEqual([["acceptEdits"], ["bypassPermissions", "auto"]]);
		expect(
			frontmatter(
				'---\nname: gh\ndescription: >\n  Reviews PRs\n  and pushes.\nargument-hint: "<pr>"\n---\nbody',
			),
		).toEqual({
			name: "gh",
			description: "Reviews PRs and pushes.",
			"argument-hint": "<pr>",
		});

		const tree: Record<number, [number, string]> = {
			20: [10, "-zsh"],
			30: [20, "claude"],
			40: [30, "/bin/zsh -c npm test"],
			50: [40, "claude -p review this"],
			61: [20, "codex"],
		};
		const proc = (p: number) =>
			tree[p] ? { ppid: tree[p]![0], args: tree[p]![1] } : undefined;
		const hOf = (s: string) => {
			const e = s.split(/\s+/)[0];
			return e === "claude" || e === "codex" ? { id: e } : null;
		};
		expect([
			ctrl.ownsPane(30, 20, proc, hOf),
			ctrl.ownsPane(50, 20, proc, hOf),
			ctrl.ownsPane(61, 20, proc, hOf),
		]).toEqual([true, false, true]);

		const cFile = join(dir, "codex-mode.jsonl");
		const row = (m: string) =>
			JSON.stringify({
				type: "turn_context",
				payload: { collaboration_mode: { mode: m } },
			});
		fs.writeFileSync(
			cFile,
			`${row("plan")}\n${JSON.stringify({ type: "response_item", payload: { output: "x".repeat(5 * 1024 * 1024) } })}\n`,
		);
		expect(await readRecordedMode("codex", cFile, "c")).toBe("plan");
		fs.appendFileSync(cFile, `${row("default")}\n`);
		expect(await readRecordedMode("codex", cFile, "c")).toBe("default");
		fs.writeFileSync(`${cFile}.new`, `${row("plan")}\n`);
		fs.renameSync(`${cFile}.new`, cFile);
		expect(await readRecordedMode("codex", cFile, "c")).toBe("plan");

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
			`${r("permission-mode", "own", "acceptEdits")}\n${r("user", "own", "plan", true)}\n${r("permission-mode", "other", "default")}\n`,
		);
		expect(await readRecordedMode("claude", clFile, "own")).toBe("acceptEdits");
		fs.appendFileSync(clFile, `${r("user", "own", "plan", false)}\n`);
		expect([
			await readRecordedMode("claude", clFile, "own"),
			await readRecordedMode("pi", clFile, "own"),
		]).toEqual(["plan", null]);
	});

	test("Claude Code live/logged modes, Shift+Tab switch, command typing & guards", async () => {
		const a = aOf("claude");
		expect(
			await rig({ pane: makePane("claude", CLAUDE_CYCLE, "plan") }).c.modes(
				a.id,
			),
		).toMatchObject({
			current: "plan",
			live: true,
			canSwitch: true,
		});
		expect(
			await rig({ loggedMode: "acceptEdits" }).c.modes(a.id),
		).toMatchObject({
			current: "acceptEdits",
			live: false,
			canSwitch: false,
		});

		const p = makePane("claude", CLAUDE_CYCLE, "default");
		await act(rig({ pane: p }).c.setMode(a, "plan"), {
			result: "ok",
			via: "tmux",
			mode: "plan",
		});
		expect(p.keys).toEqual(["BTab", "BTab"]);
		await act(
			rig({ pane: makePane("claude", CLAUDE_CYCLE, "default") }).c.setMode(
				a,
				"bypassPermissions",
			),
			{
				result: "unsupported",
				mode: "default",
			},
		);

		for (const [over, mut, target, want] of [
			[
				{ status: "busy" as const },
				(x: FakePane) => {
					x.mode = "plan";
				},
				"default",
				"busy",
			],
			[
				{},
				(x: FakePane) => {
					x.input = "draft";
				},
				"plan",
				"busy",
			],
			[
				{},
				(x: FakePane) => {
					x.dialog = true;
				},
				"plan",
				"blocked",
			],
		] as const) {
			const gp = makePane("claude", FULL_CYCLE, "default");
			mut(gp);
			await act(
				rig({ pane: gp }).c.setMode(aOf("claude", "s1", over), target),
				want,
			);
			expect(gp.keys).toEqual([]);
		}

		const cmdPane = makePane("claude", CLAUDE_CYCLE);
		await act(rig({ pane: cmdPane }).c.run(a, "/compact keep notes"), {
			result: "ok",
			via: "tmux",
		});
		expect(cmdPane.submitted).toEqual(["/compact keep notes"]);

		const stuck = makePane("claude", CLAUDE_CYCLE);
		stuck.lag = 1000;
		await act(rig({ pane: stuck }).c.run(a, "/recap"), {
			result: "failed",
			detail: expect.stringContaining("taken back"),
		});
		expect(stuck.keys).not.toContain("Enter");
		expect(stuck.keys.filter((k) => k === "BSpace")).toHaveLength(6);

		await act(
			rig({
				pane: Object.assign(makePane("claude", CLAUDE_CYCLE), {
					input: "draft",
				}),
			}).c.run(a, "/compact"),
			"busy",
		);
		await act(rig({ pane: null }).c.run(a, "/compact"), "unsupported");
		await act(
			rig({ pane: makePane("claude", CLAUDE_CYCLE) }).c.run(a, "/x\nrm"),
			"failed",
		);
		await act(
			rig({
				pane: makePane("claude", CLAUDE_CYCLE),
				agents: [aOf("cursor")],
			}).c.run(aOf("cursor"), "/help"),
			"unsupported",
		);
	});

	test("Codex, OpenCode (root/child/API/TUI), pi & omp controls", async () => {
		const a = aOf("codex", "t1");
		const r = rig({
			codexReady: true,
			codex: {
				model: "gpt-6",
				effort: "high",
				config: {
					model_reasoning_effort: "high",
					plan_mode_reasoning_effort: "xhigh",
				},
			},
			agents: [a],
		});
		await act(r.c.setMode(a, "plan"), {
			result: "ok",
			via: "codex-app-server",
			mode: "plan",
		});
		expect(r.codexCalls.at(-1)).toEqual([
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
		]);
		const cPane = makePane("codex", ["default", "plan"]);
		await act(
			rig({ pane: cPane, codexReady: false, agents: [a] }).c.setMode(a, "plan"),
			{ result: "ok", via: "tmux", mode: "plan" },
		);
		expect(cPane.keys).toEqual(["BTab"]);
		const cBusy = aOf("codex", "t1", { status: "busy" });
		const rb = rig({ codexReady: true, agents: [cBusy] });
		await act(rb.c.setMode(cBusy, "plan"), "busy");
		expect(rb.codexCalls).toEqual([]);

		const codexHome = join(dir, "codex-home");
		mkFile(
			join(codexHome, ".codex/skills/lint-fix/SKILL.md"),
			"---\nname: lint-fix\ndescription: Fix lint\n---\n",
		);
		const sp = makePane("codex", ["default", "plan"]);
		await act(
			rig({ pane: sp, home: codexHome, agents: [a] }).c.run(
				a,
				"/lint-fix src/",
			),
			"ok",
		);
		await act(
			rig({ pane: sp, home: codexHome, agents: [a] }).c.run(a, "/compact"),
			"ok",
		);
		expect(sp.submitted).toEqual(["$lint-fix src/", "/compact"]);

		const ok = (body: unknown = null): ApiResult => ({ ok: true, body });
		const ocApi =
			(
				state: { agent: string },
				active: unknown = { ses1: { type: "running" } },
			) =>
			(m: string, path: string, body?: unknown): ApiResult => {
				if (path === "/api/session/active") return ok(active);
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

		const child = aOf("opencode", "ses_kid", {
			id: "opencode:ses_root/sub:ses_kid",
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
		const rChild = rig({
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
		expect(
			(await rChild.c.commands(child.id)).commands.map((c) => c.name),
		).toEqual(["review", "Check", "status"]);
		await act(rChild.c.run(child, "/review this"), "ok");
		await act(rChild.c.run(child, "/Check selected"), "ok");
		expect(posted).toEqual([
			["/api/session/ses_kid/command", { name: "review", text: "this" }],
			[
				"/api/session/ses_kid/prompt",
				{
					text: 'Use the OpenCode skill tool with id "check".\n\nselected',
					delivery: "queue",
					resume: true,
				},
			],
		]);
		await act(rChild.c.run(child, "/undo"), "unsupported");
		session = { ...session, location: { directory: "/wrong" } };
		await act(rChild.c.run(child, "/review"), "unsupported");

		const target = aOf("opencode", "ses1");
		const ocState = { agent: "build" };
		const rOcApi = rig({ agents: [target], opencode: ocApi(ocState) });
		await act(rOcApi.c.run(target, "/status"), {
			result: "ok",
			detail: expect.stringContaining("A turn is running"),
		});
		await act(rOcApi.c.setMode(target, "plan"), {
			result: "ok",
			via: "opencode-api",
			mode: "plan",
		});
		expect(ocState.agent).toBe("plan");
		const tPane = makePane("opencode", ["build", "plan"]);
		const rOc = rig({
			pane: tPane,
			opencode: ocApi(ocState),
			agents: [target],
		});
		expect((await rOc.c.run(target, "/review HEAD~1")).via).toBe(
			"opencode-api",
		);
		expect((await rOc.c.run(target, "/gh open PR")).via).toBe("opencode-api");
		expect((await rOc.c.run(target, "/undo")).via).toBe("tmux");
		expect(tPane.submitted).toEqual(["/undo"]);
		await act(
			rig({ agents: [target], opencode: ocApi(ocState, null) }).c.run(
				target,
				"/status",
			),
			{ result: "failed" },
		);

		const guess = aOf("opencode", "ses1", {
			registered: false,
			meta: { sessionFrom: "folder" },
		});
		const gPane = makePane("opencode", ["build", "plan"]);
		await act(
			rig({
				pane: gPane,
				opencode: ocApi({ agent: "build" }),
				agents: [guess],
			}).c.run(guess, "/review"),
			"unsupported",
		);
		await act(
			rig({
				pane: gPane,
				opencode: ocApi({ agent: "build" }),
				agents: [guess],
			}).c.setMode(guess, "plan"),
			"unsupported",
		);
		expect(gPane.keys).toEqual([]);

		const first = aOf("opencode", "ses1", { cwd: "/work/one & two" });
		const second = aOf("opencode", "ses2", { cwd: "/work/three" });
		const rWs = rig({
			agents: [first, second],
			opencode: (m, path) => {
				const url = new URL(path, "http://local");
				const cwd = url.searchParams.get("location[directory]");
				if (m === "GET" && url.pathname === "/api/skill" && cwd)
					return ok({
						data: [
							{
								id: cwd === first.cwd ? "first-review" : "second-review",
								name: "Review changes",
							},
						],
					});
				return ok({ data: [] });
			},
		});
		await rWs.c.commands(first.id);
		await act(rWs.c.run(first, "/first-review check"), "ok");
		await act(rWs.c.run(second, "/first-review"), "unsupported");

		const piPane = makePane("pi", ["default"]);
		const pi = aOf("pi");
		await act(rig({ agents: [pi], pane: piPane }).c.run(pi, "/compact"), "ok");
		piPane.input = "unsent";
		await act(
			rig({ agents: [pi], pane: piPane }).c.run(pi, "/compact"),
			"busy",
		);
		await act(
			rig({ agents: [pi], pane: piPane }).c.run(
				{ ...pi, meta: { subagentOf: "parent" } },
				"/compact",
			),
			"unsupported",
		);

		let val = "a/model";
		const rs = rig({
			agents: [aOf("pi", "settings", { cwd: "/w" })],
			extension: (req) => {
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
									argumentChoices: [{ value: val, label: val }],
								},
								{
									name: "skill:tidy",
									description: "Tidy",
									source: "skill",
									path: "/w/.pi/skills/tidy/SKILL.md",
								},
								{ name: "bad name!", description: "x" },
							],
						}
					: null;
			},
		});
		await act(
			rs.c.run(aOf("pi", "settings", { cwd: "/w" }), "/model b/model"),
			{ result: "ok", via: "extension" },
		);
		expect(
			(await rs.c.commands("pi:settings")).commands.find(
				(c) => c.name === "skill:tidy",
			),
		).toMatchObject({
			source: "project",
			skill: true,
		});

		let up = false;
		let mode = "default";
		const omp = aOf("omp");
		const rVibe = rig({
			agents: [omp],
			extension: (req) => {
				if (req.kind === "mode.get")
					return { result: "ok", mode, ...(up && { vibe: true }) };
				if (req.kind === "mode.vibe.set" && up) {
					mode = "vibe";
					return { result: "ok", mode };
				}
				return { result: "unsupported" };
			},
		});
		await act(rVibe.c.setMode(omp, "vibe"), "unsupported");
		up = true;
		expect((await rVibe.c.modes(omp.id)).modes.map((m) => m.id)).toEqual([
			"default",
			"plan",
			"vibe",
		]);
		await act(rVibe.c.setMode(omp, "vibe"), { result: "ok", mode: "vibe" });

		const pending: Array<Record<string, unknown>> = [];
		const rAuth = rig({
			agents: [aOf("omp", "asked")],
			extension: (req) => {
				pending.push(req);
				return null;
			},
		});
		const read = rAuth.c.modes("omp:asked");
		await Promise.resolve();
		const requestId = pending[0]!.requestId;
		expect(
			rAuth.c.answer("omp:intruder", { requestId, result: "ok", mode: "plan" }),
		).toEqual({ ok: false });
		expect(
			rAuth.c.answer("omp:asked", { requestId, result: "ok", mode: "default" }),
		).toEqual({ ok: true });
		expect(await read).toMatchObject({ current: "default", canSwitch: true });
	});

	test("/ menu catalog, stale checks, built-in tables & picker guards", async () => {
		const home = join(dir, "home-claude");
		const proj = join(dir, "proj");
		const plug = join(home, ".claude/plugins/cache/m/gh/1.0.0");
		fs.mkdirSync(join(proj, ".git"), { recursive: true });
		mkFile(
			join(proj, ".claude/commands/ship.md"),
			"---\ndescription: Ship it\nargument-hint: <version>\n---\nbody",
		);
		mkFile(
			join(home, ".claude/skills/hidden/SKILL.md"),
			"---\nname: hidden\nuser-invocable: false\n---\n",
		);
		mkFile(
			join(plug, "skills/review/SKILL.md"),
			"---\nname: review\ndescription: Review a PR\n---\n",
		);
		mkFile(
			join(home, ".claude/settings.json"),
			JSON.stringify({ enabledPlugins: { "gh@m": true, "off@m": false } }),
		);
		mkFile(
			join(home, ".claude/plugins/installed_plugins.json"),
			JSON.stringify({
				plugins: { "gh@m": [null, { scope: "user", installPath: plug }] },
			}),
		);
		const names = (
			await rig({
				pane: makePane("claude", CLAUDE_CYCLE),
				home,
				version: "2.1.330",
			}).c.commands("claude:s1")
		).commands.map((c) => `${c.source}:${c.name}`);
		expect(names).toEqual(
			expect.arrayContaining([
				"builtin:compact",
				"project:ship",
				"plugin:gh:review",
			]),
		);
		expect(names).not.toContain("user:hidden");
		expect(
			(
				await rig({
					pane: makePane("claude", CLAUDE_CYCLE),
					version: "2.2.0",
				}).c.commands("claude:s1")
			).stale,
		).toBe(true);

		for (const b of [
			builtinsFor("claude", "2.1.332")!,
			builtinsFor("codex", "codex-cli 0.172.0")!,
			builtinsFor("omp", "19.1.1")!,
			builtinsFor("antigravity", "1.5.25")!,
		]) {
			expect(b.stale).toBe(false);
			expect(new Set(b.commands.map((x) => x.name)).size).toBe(
				b.commands.length,
			);
		}
		expect(builtinsFor("antigravity", "1.5.26")?.stale).toBe(true);

		const busy = aOf("codex", "test", { status: "busy" });
		expect(
			(await rig({ agents: [busy], codexReady: true }).c.modes(busy.id))
				.canSwitch,
		).toBe(false);
		await act(
			rig({ agents: [busy], codexReady: true }).c.setMode(busy, "plan"),
			"busy",
		);
		for (const h of ["codex", "opencode", "claude"] as const) {
			const ag = aOf(h, "test");
			const pane = makePane(h, ["default", "plan"]);
			pane.type("unfinished input");
			const r = rig({
				agents: [ag],
				pane,
				codexReady: true,
				opencode: () => ({ ok: true, body: { agent: "build" } }),
			});
			expect((await r.c.modes(ag.id)).canSwitch).toBe(false);
			pane.dialog = true;
			expect((await r.c.modes(ag.id)).canSwitch).toBe(false);
		}
	});
});
