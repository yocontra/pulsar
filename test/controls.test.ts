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
import { readRecordedSettings } from "../src/service/recorded-mode.ts";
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
type PaneH = "claude" | "codex" | "opencode";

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
	fallback?: (enabled: boolean) => void;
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
const CODEX_REPLIES: Record<string, object> = {
	"thread/read": {
		thread: { id: "t", model: "gpt-6", reasoningEffort: "high" },
	},
	"config/read": {
		config: {
			model_reasoning_effort: "high",
			plan_mode_reasoning_effort: "xhigh",
		},
	},
	"collaborationMode/list": {
		data: [
			{ name: "Plan", mode: "plan", model: null, reasoning_effort: "medium" },
		],
	},
};
function rig(opts: RigOpts = {}) {
	const pane = opts.pane ?? null;
	const codexCalls: Array<[string, unknown]> = [];
	const agents = opts.agents ?? [aOf("claude")];
	let c: ctrl.Controls;
	const ext = opts.extension
		? ({
				emit: (ev: string, d: unknown) => {
					const req = ev === "control" ? (d as Record<string, unknown>) : null;
					const ans = req && opts.extension!(req);
					if (ans)
						queueMicrotask(() =>
							c.answer(agents[0]!.id, { requestId: req!.requestId, ...ans }),
						);
				},
			} as Caller)
		: undefined;
	let fallback = false;
	c = new ctrl.Controls({
		yolo: opts.fallback
			? {
					get: () => fallback,
					set: (agentId, enabled) => {
						opts.fallback!(enabled);
						fallback = enabled;
						return { agentId, yolo: enabled, approvedPending: 0 };
					},
				}
			: undefined,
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
					if (m === "thread/settings/update" && pane)
						pane.mode = (
							p as { collaborationMode: { mode: string } }
						).collaborationMode.mode;
					return CODEX_REPLIES[m] ?? {};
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
	test("parseCommand, claudePath, frontmatter, ownsPane & recorded mode", async () => {
		expect([
			ctrl.parseCommand("/gh:review 123 --fast"),
			ctrl.parseCommand("/compact\nrm"),
			ctrl.claudePath("default", "plan"),
			frontmatter("---\nname: gh\ndescription: >\n  Reviews PRs.\n---\nbody"),
		]).toEqual([
			{ name: "gh:review", args: "123 --fast" },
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
			(await readRecordedSettings("codex", cFile, "c"))?.mode,
			(await readRecordedSettings("claude", clFile, "own"))?.mode,
			(await readRecordedSettings("pi", clFile, "own"))?.mode ?? null,
		]).toEqual(["plan", "acceptEdits", null]);
	});

	test("Codex keeps policy separate from collaboration and scopes YOLO to a connected thread", async () => {
		const a = aOf("codex", "one");
		const b = aOf("codex", "two");
		const pane = makePane("codex", ["default", "plan"]);
		const { c } = rig({
			agents: [a, b],
			pane,
			ports: {
				codexSettings: (id) =>
					id === "one"
						? {
								connected: true,
								mode: "plan",
								policy: "never · dangerFullAccess",
								nativeYolo: true,
							}
						: { connected: false },
				recordedMode: async () => ({
					mode: "default",
					permissionPolicy: "never · workspace-write",
					nativeYolo: false,
				}),
			},
		});
		expect(await c.modes(a.id)).toMatchObject({
			current: "plan",
			live: true,
			nativeYolo: true,
			policyLive: true,
		});
		expect(await c.modes(b.id)).toMatchObject({
			current: "default",
			live: false,
			nativeYolo: false,
			policyLive: false,
		});
		expect(await Promise.all([c.canYolo(a), c.canYolo(b)])).toEqual([
			true,
			false,
		]);
		const file = join(dir, "codex-policy.jsonl");
		mkFile(
			file,
			`${JSON.stringify({
				type: "turn_context",
				payload: {
					approval_policy: "never",
					sandbox_policy: { type: "danger-full-access" },
					collaboration_mode: { mode: "default" },
				},
			})}\n`,
		);
		expect(await readRecordedSettings("codex", file, "one")).toMatchObject({
			mode: "default",
			nativeYolo: true,
		});
	});

	test("Codex uses the latest matching thread settings when turn_context omits mode", async () => {
		const file = join(dir, "settings.jsonl");
		const event = (thread_id: string, mode: string, profile: string) =>
			`${JSON.stringify({ type: "event_msg", payload: { type: "thread_settings_applied", thread_id, thread_settings: { collaboration_mode: { mode }, approval_policy: "never", permission_profile: { type: profile } } } })}\n`;
		mkFile(
			file,
			event("one", "plan", "disabled") + event("other", "default", "managed"),
		);
		expect(await readRecordedSettings("codex", file, "one")).toMatchObject({
			mode: "plan",
			nativeYolo: true,
		});
		const policy = `${JSON.stringify({
			type: "turn_context",
			payload: {
				approval_policy: "on-request",
				sandbox_policy: { type: "read-only" },
			},
		})}\n`;
		const mode = `${JSON.stringify({
			type: "turn_context",
			payload: { collaboration_mode: { mode: "plan" } },
		})}\n`;
		for (const rows of [
			policy + mode,
			mode + policy,
			event("one", "plan", "disabled") + policy,
		]) {
			mkFile(file, rows);
			expect(await readRecordedSettings("codex", file, "one")).toMatchObject({
				mode: "plan",
				nativeYolo: false,
			});
		}
		mkFile(file, event("one", "default", "managed"));
		expect(await readRecordedSettings("codex", file, "one")).toMatchObject({
			mode: "default",
			nativeYolo: false,
		});
	});

	test("only full access in the Codex adapter denotes native YOLO", async () => {
		const agent = aOf("codex", "managed", { meta: { acp: "1" } });
		for (const mode of [
			"agent",
			"agent-full-access",
			"workspace-write",
			"read-only",
		]) {
			const { c } = rig({
				agents: [agent],
				extension: () => ({ result: "ok", mode, collaborationMode: "plan" }),
			});
			expect(await c.modes(agent.id)).toMatchObject({
				current: mode,
				nativeYolo: mode === "agent-full-access",
				collaborationMode: "plan",
				permissionPolicy: mode,
			});
		}
	});
	test("ACP reports plan and native permissions independently", async () => {
		const agent = aOf("kimi", "managed", { meta: { acp: "1" } });
		const { c } = rig({
			agents: [agent],
			extension: () => ({
				result: "ok",
				mode: "plan",
				permissionPolicy: "yolo",
			}),
		});
		expect(await c.modes(agent.id)).toMatchObject({
			current: "plan",
			nativeYolo: true,
			permissionPolicy: "yolo",
			policyLive: true,
		});
	});

	test("Claude Code live/logged modes, Shift+Tab switch, command typing & guards", async () => {
		const a = aOf("claude");
		const p = makePane("claude", CLAUDE_CYCLE, "default");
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
		p.dialog = true;
		await act(rig({ pane: p }).c.setMode(a, "auto"), "blocked");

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
	});

	test("only one operation at a time types in a terminal", async () => {
		const a = aOf("claude");
		const pane = makePane("claude", CLAUDE_CYCLE, "default");
		const { c } = rig({ pane });
		const results = async (ops: Promise<{ result: ControlOutcome }>[]) =>
			(await Promise.all(ops)).map((r) => r.result);

		expect(await results([c.run(a, "/compact"), c.run(a, "/compact")])).toEqual(
			["ok", "busy"],
		);
		expect(pane.submitted).toEqual(["/compact"]);

		expect(
			await results([c.setMode(a, "plan"), c.setMode(a, "acceptEdits")]),
		).toEqual(["ok", "busy"]);
		expect(pane.mode).toBe("plan");
		expect(pane.keys.filter((k) => k === "BTab")).toHaveLength(2);

		expect(
			await results([c.setMode(a, "acceptEdits"), c.run(a, "/recap")]),
		).toEqual(["ok", "busy"]);
		await act(c.run(a, "/recap"), "ok");
		expect(pane.submitted).toEqual(["/compact", "/recap"]);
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
		const autoPane = makePane("opencode", ["build", "plan"]);
		const render = autoPane.render;
		autoPane.render = () => render().replace("Build ·", "Build auto ·");
		const rOc = rig({
			pane: autoPane,
			opencode: ocApi(ocState),
			agents: [target],
		});
		expect(await rOc.c.modes(target.id)).toMatchObject({
			current: "build",
			nativeYolo: true,
			policyLive: true,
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
		expect((await rOc.c.modes(target.id)).nativeYolo).toBeUndefined();
		expect([
			(await rOc.c.run(target, "/review HEAD~1")).via,
			(await rOc.c.run(target, "/undo")).via,
		]).toEqual(["opencode-api", "tmux"]);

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
			rAuth.c.answer("omp:asked", {
				requestId,
				result: "ok",
				mode: "default",
				permissionPolicy: "yolo",
			}),
		]).toEqual([{ ok: false }, { ok: true }]);
		expect(await read).toMatchObject({
			current: "default",
			canSwitch: true,
			nativeYolo: true,
			policyLive: true,
		});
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

test("one YOLO setting prefers native Codex permissions, preserves plan, and restores the prior sandbox", async () => {
	const a = aOf("codex"),
		writes: boolean[] = [];
	const initial = {
		approvalPolicy: "on-request",
		sandboxPolicy: { type: "readOnly", networkAccess: false },
	};
	let permissions = initial;
	const { c } = rig({
		agents: [a],
		fallback: (v) => writes.push(v),
		ports: {
			codexSettings: () => ({
				connected: true,
				mode: "plan",
				policy: permissions.approvalPolicy,
				nativeYolo: permissions.approvalPolicy === "never",
				permissions,
			}),
			codex: async (calls) => {
				const [method, params] = calls[0]!;
				expect(method).toBe("thread/settings/update");
				expect(params).not.toHaveProperty("collaborationMode");
				const { threadId, ...rest } = params as typeof initial & {
					threadId: string;
				};
				expect(threadId).toBe(a.sessionId!);
				permissions = rest;
				return [{}];
			},
		},
	});
	const actor = { kind: "terminal" } as const;
	await c.setYolo(a.id, true, actor);
	expect(permissions.sandboxPolicy.type).toBe("dangerFullAccess");
	expect(await c.modes(a.id)).toMatchObject({ current: "plan", yolo: true });
	await c.setYolo(a.id, false, actor);
	expect(permissions).toEqual(initial);
	expect(writes).toEqual([]);
});
test("YOLO uses the advertised ACP policy and falls back only without a native control", async () => {
	const a = aOf("kimi", "t", { meta: { acp: "1" } });
	let policy = "default",
		supports = true;
	const writes: boolean[] = [];
	const { c } = rig({
		agents: [a],
		fallback: (v) => writes.push(v),
		extension: (req) => {
			if (req.kind === "permission.set") {
				policy = String(req.mode);
				return { result: "ok" };
			}
			return {
				result: "ok",
				mode: "plan",
				permissionPolicy: policy,
				permissionChoices: supports ? [{ id: "default" }, { id: "yolo" }] : [],
			};
		},
	});
	const actor = { kind: "terminal" } as const;
	await c.setYolo(a.id, true, actor);
	expect(policy).toBe("yolo");
	await c.setYolo(a.id, false, actor);
	expect(policy).toBe("default");
	supports = false;
	await c.setYolo(a.id, true, actor);
	supports = true;
	await c.setYolo(a.id, true, actor);
	expect(policy).toBe("yolo");
	expect(writes).toEqual([true, false]);
	await expect(
		c.setYolo(a.id, false, { kind: "agent", agentId: a.id }),
	).rejects.toMatchObject({ code: "forbidden" });
});

test("refuse global or unsupported model changes before sending terminal input", async () => {
	for (const h of [
		"antigravity",
		"cursor",
		"copilot",
		"kiro",
		"vscode",
		"unknown",
	]) {
		const a = aOf(h);
		const { c } = rig({ agents: [a] });
		expect((await c.run(a, "/model vendor/model")).result).toBe("unsupported");
	}
});

test("Claude uses only the confirmed session key, even with a slow picker", async () => {
	const prev = process.env.CLAUDE_CONFIG_DIR;
	const conf = join(dir, "model-qa");
	process.env.CLAUDE_CONFIG_DIR = conf;
	try {
		const a = aOf("claude");
		fs.mkdirSync(join(conf, "sessions"), { recursive: true });
		fs.writeFileSync(
			join(conf, "sessions", "4242.json"),
			JSON.stringify({ pid: a.pid, sessionId: a.sessionId, status: "idle" }),
		);
		fs.mkdirSync(join(conf, "cache", "model-catalog"), { recursive: true });
		fs.writeFileSync(
			join(conf, "cache", "model-catalog", "qa-cc.json"),
			JSON.stringify({
				fetchedAt: 5,
				catalog: {
					surface: "cc",
					config: { models: [{ id: "claude-sonnet", name: "Sonnet" }] },
				},
			}),
		);
		for (const safe of [true, false]) {
			const keys: string[] = [];
			let frames = 0;
			let input = "";
			const { c } = rig({
				agents: [a],
				ports: {
					pane: async () => "%1",
					sleep: async () => {},
					text: async (_, t) => {
						input = t;
						return { ok: true };
					},
					keys: async (_, ks) => {
						keys.push(...ks);
						return { ok: true };
					},
					capture: async () => {
						if (!keys.length) return [RULE, `❯ ${input}`, RULE].join("\n");
						if (keys.includes("s"))
							return [
								"❯ /model",
								"Set model to Sonnet for this session only",
								RULE,
								"❯ ",
								RULE,
							].join("\n");
						const second = ++frames > 2;
						return [
							"Select model",
							second ? "1. Opus" : "❯ 1. Opus",
							second ? "❯ 2. Sonnet" : "2. Sonnet",
							(safe ? "s to use this session only · " : "") +
								"enter to save · esc to cancel",
						].join("\n");
					},
				},
			});
			expect((await c.run(a, "/model unlisted")).result).toBe("unsupported");
			expect(input).toBe("");
			expect((await c.run(a, "/model claude-sonnet")).result).toBe(
				safe ? "ok" : "failed",
			);
			expect(input).toBe("/model");
			expect(keys).toEqual(["Enter", "Down", safe ? "s" : "Escape"]);
		}
	} finally {
		if (prev === undefined) delete process.env.CLAUDE_CONFIG_DIR;
		else process.env.CLAUDE_CONFIG_DIR = prev;
	}
});

test("pi and OMP switch through their extension and reject busy changes", async () => {
	for (const h of ["pi", "omp"]) {
		const a = aOf(h);
		const calls: unknown[] = [];
		const { c } = rig({
			agents: [a],
			extension: (req) => {
				calls.push([req.kind, req.line]);
				return { result: "ok" };
			},
		});
		expect((await c.run(a, "/model vendor/next")).result).toBe("ok");
		a.status = "busy";
		expect((await c.run(a, "/model vendor/other")).result).toBe("busy");
		expect(calls).toEqual([["setting", "/model vendor/next"]]);
	}
});

test("frontmatter reads keys from a file with CRLF line endings", () => {
	expect(
		frontmatter(
			'---\r\nname: deploy\r\ndescription: >\r\n  Ship it\r\n  now.\r\nuser-invocable: false\r\nargument-hint: "[env]"\r\n---\r\nbody\r\n',
		),
	).toEqual({
		name: "deploy",
		description: "Ship it now.",
		"user-invocable": "false",
		"argument-hint": "[env]",
	});
});
