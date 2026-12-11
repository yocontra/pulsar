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
const FOOTER: Record<string, string> = {
	default: "⏸ manual mode on · ? for shortcuts",
	acceptEdits: "⏵⏵ accept edits on (shift+tab to cycle)",
	plan: "⏸ plan mode on (shift+tab to cycle)",
	auto: "⏵⏵ auto mode on (shift+tab to cycle)",
};
type PaneH = "claude" | "codex" | "opencode" | "pi";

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
				claude: `${RULE}\n\x1b[39m❯\u00a0${p.input || dim('Try "fix lint errors"')}\n${RULE}\n  ${FOOTER[p.mode] ?? "?"}\n`,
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
	home?: string;
	version?: string | null;
	agents?: Agent[];
	opencode?: (m: string, path: string, body?: unknown) => ApiResult;
	extension?: (req: Record<string, unknown>) => Record<string, unknown> | null;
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
							thread: { id: "t", model: "gpt-6", reasoningEffort: "high" },
						};
					if (m === "config/read")
						return {
							config: {
								model_reasoning_effort: "high",
								plan_mode_reasoning_effort: "xhigh",
							},
						};
					if (m === "collaborationMode/list")
						return {
							data: [
								{
									name: "Plan",
									mode: "plan",
									model: null,
									reasoning_effort: "medium",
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
async function act(
	p: Promise<{ result: ControlOutcome }>,
	want: ControlOutcome | Record<string, unknown>,
) {
	const r = await p;
	if (typeof want === "string") expect(r.result).toBe(want);
	else expect(r).toMatchObject(want);
}

describe("controls", () => {
	test("parseCommand, claudePath, frontmatter, ownsPane & readRecordedMode", async () => {
		expect([
			ctrl.parseCommand("/gh:review 123 --fast"),
			ctrl.parseCommand("compact"),
			ctrl.parseCommand("/compact\nrm"),
			ctrl.claudePath("default", "plan"),
			frontmatter("---\nname: gh\ndescription: >\n  Reviews PRs.\n---\nbody"),
		]).toEqual([
			{ name: "gh:review", args: "123 --fast" },
			null,
			null,
			["acceptEdits"],
			{ name: "gh", description: "Reviews PRs." },
		]);

		const tree: Record<number, [number, string]> = {
			20: [10, "-zsh"],
			30: [20, "claude"],
			40: [30, "/bin/zsh -c npm test"],
			50: [40, "claude -p review this"],
		};
		const proc = (p: number) =>
			tree[p] ? { ppid: tree[p]![0], args: tree[p]![1] } : undefined;
		const hOf = (s: string) =>
			s.split(/\s+/)[0] === "claude" ? { id: "claude" } : null;
		expect([
			ctrl.ownsPane(30, 20, proc, hOf),
			ctrl.ownsPane(50, 20, proc, hOf),
		]).toEqual([true, false]);

		const cFile = join(dir, "codex-mode.jsonl");
		const clFile = join(dir, "claude-mode.jsonl");
		fs.writeFileSync(
			cFile,
			`${JSON.stringify({ type: "turn_context", payload: { collaboration_mode: { mode: "plan" } } })}\n`,
		);
		fs.writeFileSync(
			clFile,
			`${JSON.stringify({ type: "permission-mode", sessionId: "own", permissionMode: "acceptEdits" })}\n${JSON.stringify({ type: "user", sessionId: "own", permissionMode: "plan", isSidechain: true })}\n`,
		);
		expect([
			await readRecordedMode("codex", cFile, "c"),
			await readRecordedMode("claude", clFile, "own"),
			await readRecordedMode("pi", clFile, "own"),
		]).toEqual(["plan", "acceptEdits", null]);
	});

	test("Claude Code live/logged modes, Shift+Tab switch, command typing & guards", async () => {
		const a = aOf("claude");
		const p = makePane("claude", CLAUDE_CYCLE, "default");
		const blocked = makePane("claude", CLAUDE_CYCLE, "default");
		expect(
			await rig({ pane: makePane("claude", CLAUDE_CYCLE, "plan") }).c.modes(
				a.id,
			),
		).toMatchObject({ current: "plan", live: true, canSwitch: true });
		expect(
			await rig({ loggedMode: "acceptEdits" }).c.modes(a.id),
		).toMatchObject({
			current: "acceptEdits",
			live: false,
			canSwitch: false,
		});
		await act(rig({ pane: p }).c.setMode(a, "plan"), {
			result: "ok",
			via: "tmux",
			mode: "plan",
		});
		expect(p.keys).toEqual(["BTab", "BTab"]);
		await act(
			rig({ pane: makePane("claude", CLAUDE_CYCLE) }).c.setMode(
				a,
				"bypassPermissions",
			),
			{ result: "unsupported", mode: "default" },
		);
		blocked.dialog = true;
		await act(rig({ pane: blocked }).c.setMode(a, "plan"), "blocked");

		const cmdPane = makePane("claude", CLAUDE_CYCLE);
		const stuck = makePane("claude", CLAUDE_CYCLE);
		await act(rig({ pane: cmdPane }).c.run(a, "/compact keep notes"), {
			result: "ok",
			via: "tmux",
		});
		expect(cmdPane.submitted).toEqual(["/compact keep notes"]);
		stuck.lag = 1000;
		await act(rig({ pane: stuck }).c.run(a, "/recap"), {
			result: "failed",
			detail: expect.stringContaining("taken back"),
		});
		expect(stuck.keys.filter((k) => k === "BSpace").length).toBe(6);
		await act(rig({ pane: null }).c.run(a, "/compact"), "unsupported");
		await act(rig({ pane: cmdPane }).c.run(a, "/x\nrm"), "failed");
	});

	test("Codex, OpenCode (root/child/API/TUI), pi & omp controls", async () => {
		const a = aOf("codex", "t1");
		const r = rig({ codexReady: true, agents: [a] });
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

		const codexHome = join(dir, "codex-home");
		const sp = makePane("codex", ["default", "plan"]);
		mkFile(
			join(codexHome, ".codex/skills/lint-fix/SKILL.md"),
			"---\nname: lint-fix\ndescription: Fix lint\n---\n",
		);
		await act(
			rig({ pane: sp, home: codexHome, agents: [a] }).c.run(
				a,
				"/lint-fix src/",
			),
			"ok",
		);
		expect(sp.submitted).toEqual(["$lint-fix src/"]);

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
				if (m === "POST" && path.endsWith("/agent")) {
					state.agent = (body as { agent: string }).agent;
					return ok();
				}
				if (m === "GET" && path === "/api/session/ses1")
					return ok({ data: { id: "ses1", agent: state.agent } });
				return ok({ data: [] });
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
		await act(rChild.c.run(child, "/review this"), "ok");
		await act(rChild.c.run(child, "/Check selected"), "ok");
		expect(posted.map((p) => p[0])).toEqual([
			"/api/session/ses_kid/command",
			"/api/session/ses_kid/prompt",
		]);
		session = { ...session, location: { directory: "/wrong" } };
		await act(rChild.c.run(child, "/review"), "unsupported");

		const target = aOf("opencode", "ses1");
		const ocState = { agent: "build" };
		const rOcApi = rig({ agents: [target], opencode: ocApi(ocState) });
		const rOc = rig({
			pane: makePane("opencode", ["build", "plan"]),
			opencode: ocApi(ocState),
			agents: [target],
		});
		await act(rOcApi.c.run(target, "/status"), {
			result: "ok",
			detail: expect.stringContaining("A turn is running"),
		});
		await act(rOcApi.c.setMode(target, "plan"), {
			result: "ok",
			via: "opencode-api",
			mode: "plan",
		});
		expect([
			(await rOc.c.run(target, "/review HEAD~1")).via,
			(await rOc.c.run(target, "/undo")).via,
		]).toEqual(["opencode-api", "tmux"]);
		await act(
			rig({ agents: [target], opencode: ocApi(ocState, null) }).c.run(
				target,
				"/status",
			),
			{ result: "failed" },
		);

		const pi = aOf("pi");
		await act(
			rig({ agents: [pi], pane: makePane("pi", ["default"]) }).c.run(
				{ ...pi, meta: { subagentOf: "parent" } },
				"/compact",
			),
			"unsupported",
		);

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
		expect([
			rAuth.c.answer("omp:intruder", { requestId, result: "ok", mode: "plan" }),
			rAuth.c.answer("omp:asked", { requestId, result: "ok", mode: "default" }),
		]).toEqual([{ ok: false }, { ok: true }]);
		expect(await read).toMatchObject({ current: "default", canSwitch: true });
	});

	test("/ menu catalog, stale checks, built-in tables & picker guards", async () => {
		const home = join(dir, "home-claude");
		const proj = join(dir, "proj");
		const plug = join(home, ".claude/plugins/cache/m/gh/1.0.0");
		fs.mkdirSync(join(proj, ".git"), { recursive: true });
		mkFile(
			join(proj, ".claude/commands/ship.md"),
			"---\ndescription: Ship it\n---\n",
		);
		mkFile(
			join(home, ".claude/skills/hidden/SKILL.md"),
			"---\nname: hidden\nuser-invocable: false\n---\n",
		);
		mkFile(join(plug, "skills/review/SKILL.md"), "---\nname: review\n---\n");
		mkFile(
			join(home, ".claude/settings.json"),
			JSON.stringify({ enabledPlugins: { "gh@m": true } }),
		);
		mkFile(
			join(home, ".claude/plugins/installed_plugins.json"),
			JSON.stringify({
				plugins: { "gh@m": [{ scope: "user", installPath: plug }] },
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
		expect([
			builtinsFor("claude", "2.1.332")?.stale,
			builtinsFor("antigravity", "1.5.26")?.stale,
		]).toEqual([false, true]);

		const busy = aOf("codex", "test", { status: "busy" });
		const cl = aOf("claude", "test");
		const clPane = makePane("claude", ["default", "plan"]);
		await act(
			rig({ agents: [busy], codexReady: true }).c.setMode(busy, "plan"),
			"busy",
		);
		clPane.type("unfinished input");
		expect(
			(await rig({ agents: [cl], pane: clPane }).c.modes(cl.id)).canSwitch,
		).toBe(false);
	});
});
