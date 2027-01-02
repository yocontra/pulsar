import {
	afterAll,
	beforeAll,
	describe,
	expect,
	setDefaultTimeout,
	test,
} from "bun:test";
import { execFileSync } from "node:child_process";
import {
	mkdirSync,
	mkdtempSync,
	readFileSync,
	realpathSync,
	rmSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { delimiter, join } from "node:path";
import { convertSession } from "../src/convert/index.ts";
import type { LaunchHarness, LaunchState } from "../src/http/wire.ts";
import { StaticIdentity } from "../src/net/identity.ts";
import {
	harnessCommand,
	type LaunchDeps,
	Launches,
	parseLaunchParams,
	parseProbe,
	terminalDialog,
} from "../src/service/launch.ts";
import { HttpTransport } from "../src/transport/http.ts";
import type { Agent } from "../src/types.ts";
import { createFedHarness, type FedNode as Node } from "./fed-harness.ts";
import { g } from "./git-repo.ts";
import {
	errorCodeOf as code,
	restoreEnv,
	until,
	withEnv,
	withTempDir,
	writeFakeBin,
} from "./helpers.ts";
import {
	enrollPasskey,
	openSse,
	post,
	postAs,
	startSession,
} from "./http-harness.ts";

setDefaultTimeout(30_000);
const HAS_TMUX = Boolean(Bun.which("tmux"));
const SOCKET = `pulsar-launch-${process.pid}`;
const root = realpathSync(mkdtempSync(join(tmpdir(), "pulsar-launch-")));
const [HOME, tmuxDir] = [
	join(root, "home"),
	mkdtempSync(join(tmpdir(), "plt-")),
];
const [FAKE, project] = [join(root, "fake-harness.sh"), join(HOME, "proj")];

let mode: "plain" | "auth" = "plain";
let [logN, nonceN] = [0, 0];
const resumedArgs: string[][] = [];
const sends: { agentId: string; body: string }[] = [];

writeFileSync(
	FAKE,
	'#!/bin/sh\n[ "$1" = auth ] && { [ -n "$PULSAR_ACP_LAUNCH_AUTH" ] && : > "$PULSAR_ACP_LAUNCH_AUTH"; exit 3; }\necho "ready"\nwhile read line; do echo "got:$line" >> "$2"; done\n',
);

const fed = createFedHarness("launch");
const { OWNER, USER, VERIFIED, tailnet, originOf } = fed;
const tmux = (...a: string[]) =>
	execFileSync("tmux", ["-L", SOCKET, ...a], { encoding: "utf8" });
const kill = (s?: string | null) => {
	try {
		if (s) tmux("kill-session", "-t", `=${s}`);
	} catch {}
};
const git = (c: string, ...a: string[]) => g(c, ...a).trim();
const nonce = () => `test-nonce-${process.pid}-${nonceN++}`;
const lp = (o: Record<string, unknown> = {}) => ({
	nonce: nonce(),
	cwd: project,
	harness: "pi",
	workspace: "current",
	...o,
});

function reg(
	s: LaunchState,
	h: LaunchHarness = "pi",
	sid?: string,
	acp = false,
	cfg?: { model: string; effort: string },
	keep = false,
) {
	const pid = Number(
		tmux(
			"display-message",
			"-p",
			"-t",
			`=${s.session!}:`,
			"#{pane_pid}",
		).trim(),
	);
	const a = fed.agent(
		home,
		{
			harness: h,
			pid,
			cwd: s.cwd,
			...(sid && { sessionId: sid }),
			...(acp && {
				meta: {
					acp: "1",
					acpResume: "1",
					...(cfg && { acpEffort: cfg.effort }),
				},
			}),
			...(cfg && { model: cfg.model }),
		},
		{
			autoInterrupt: false,
			onEmit: (ev, data) => {
				if (ev !== "push") return;
				const d = data as { text?: unknown; message: { id: string } };
				sends.push({ agentId: a.agent.id, body: String(d.text ?? "") });
				if (cfg)
					setTimeout(
						() => home.service.mailbox.ack(a.agent, d.message.id, "acp"),
						10,
					);
			},
		},
	);
	return Object.assign(a, {
		[Symbol.dispose]: () => {
			a.close();
			if (!keep) kill(s.session);
		},
	});
}

const now = (id: string, n = home) => n.service.launches.get(id)!;
const wait = async (
	s: LaunchState | string,
	step: LaunchState["step"],
	ms = 5000,
	n = home,
) => {
	const id = typeof s === "string" ? s : s.id;
	await until(() => now(id, n)?.step === step, ms);
	return now(id, n);
};
const lh = (p: Record<string, unknown>, m: string | null = null) =>
	home.service.launches.launch(VERIFIED, m, p);
const sh = (p: Record<string, unknown>) =>
	home.service.launches.start(VERIFIED, p);
const st = (a: Agent, v: "idle" | "busy") =>
	home.service.registry.setStatus(a, v);
const fail = async (p: Promise<unknown>, exp = "bad_request") =>
	expect(await code(p)).toBe(exp);

let [home, relay]: [Node, Node] = [undefined!, undefined!];
let phone: Awaited<ReturnType<typeof fed.enrollOn>>;
const [oldHome, oldTmp, oldPath] = [
	process.env.HOME,
	process.env.TMUX_TMPDIR,
	process.env.PATH,
];

beforeAll(async () => {
	mkdirSync(project, { recursive: true });
	mkdirSync(join(HOME, "bin"));
	for (const b of ["codex", "agy", "pulsar"])
		writeFakeBin(join(HOME, "bin"), b, "#!/bin/sh\n");
	writeFileSync(
		join(HOME, ".profile"),
		'PATH="$HOME/bin:$PATH"; export PATH\n',
	);
	// The real lsof can need more than its limit on a busy machine. No process
	// has a session file open here, so its answer is an empty list and exit 1.
	const real = Bun.which("lsof");
	mkdirSync(join(root, "bin"));
	writeFakeBin(
		join(root, "bin"),
		"lsof",
		`#!/bin/sh\n[ "$2" = -t ] && exit 1\nexec "${real ?? "/usr/sbin/lsof"}" "$@"\n`,
	);
	process.env.PATH = `${join(root, "bin")}${delimiter}${oldPath}`;
	process.env.HOME = HOME;
	process.env.TMUX_TMPDIR = tmuxDir;
	delete process.env.TMUX;
	tailnet.add("phone");
	const launch = {
		tmux: { socket: SOCKET },
		shell: "/bin/sh",
		timing: {
			pollMs: 40,
			readyMs: 4000,
			terminalMs: 6000,
			quietPolls: 3,
			followMs: 60,
		},
		command: (_h: unknown, args?: string[]) => {
			if (args) resumedArgs.push(args);
			const log = join(root, `typed-${logN++}.txt`);
			writeFileSync(log, "");
			return `exec /bin/sh '${FAKE}' ${mode} '${log}'`;
		},
	};
	const opts = {
		intervals: { requestTimeoutMs: 3000 },
		service: () => ({ launch }),
	};
	[home, relay] = await Promise.all([
		fed.startNode("home", opts),
		fed.startNode("relay", opts),
	]);
	await fed.discoverAll();
	await until(() => relay.fed.machineIdOf("home") !== null, 5000);
	phone = await fed.enrollOn(home);
});

afterAll(async () => {
	await fed.stopAll();
	if (HAS_TMUX)
		try {
			tmux("kill-server");
		} catch {}
	restoreEnv("HOME", oldHome);
	restoreEnv("TMUX_TMPDIR", oldTmp);
	restoreEnv("PATH", oldPath);
	rmSync(root, { recursive: true, force: true });
	rmSync(tmuxDir, { recursive: true, force: true });
});

test.skipIf(process.platform === "win32")(
	"harnessCommand, parseLaunchParams, terminalDialog & probe",
	() =>
		withTempDir("launch-modes-", async (bin) => {
			writeFakeBin(bin, "claude", "#!/bin/sh\nprintf claude\n");
			writeFakeBin(bin, "claude-agent-acp", "#!/bin/sh\n");
			writeFakeBin(bin, "pulsar", '#!/bin/sh\nprintf \'%s %s\' "$1" "$2"\n');
			expect(
				execFileSync("/bin/sh", ["-c", harnessCommand("claude")], {
					env: { PATH: bin },
					encoding: "utf8",
				}).trim(),
			).toBe("acp claude");
			expect([
				harnessCommand("omp"),
				harnessCommand("antigravity", undefined, true),
				terminalDialog("Do you trust the files in this folder?"),
				terminalDialog("Trust this repository?\n/w\n❯ No, exit"),
				terminalDialog("> ready"),
				...parseProbe("\x1b[1mPULSAR_BIN:pi:/u/bin/pi\x1b[0m\n/u/bin/codex\n"),
			]).toEqual([
				"exec omp",
				"exec agy",
				"folder trust",
				"folder trust",
				null,
				"pi",
			]);

			const ok = {
				nonce: "abcdefgh12",
				cwd: "/w",
				harness: "claude",
				workspace: "current",
			};
			expect(parseLaunchParams(ok)).toEqual(ok as never);
			expect(() =>
				parseLaunchParams({ ...ok, harness: "omp", model: "m" }),
			).toThrow("require a managed ACP launch");
			expect(() =>
				parseLaunchParams({ ...ok, workspace: "worktree", branch: "-f" }),
			).toThrow(/launch:/);
		}),
);

test("a profile cannot add settings that a resumed or native launch refuses", async () => {
	const profile = (name: string, over: Record<string, unknown>) =>
		home.service.store.upsertProfile({
			name,
			harness: "claude",
			model: null,
			effort: null,
			promptPrefix: null,
			tags: [],
			worktree: false,
			copyEnv: false,
			setupCmd: null,
			...over,
		} as never).id;
	const id = "11550000-0000-4000-8000-000000000988";
	const base = { harness: "claude", cwd: project };
	for (const over of [
		{ model: "opus" },
		{ promptPrefix: "Be brief" },
		{ worktree: true },
	]) {
		const p = profile(`p-${Object.keys(over)[0]}`, over);
		expect(() => sh(lp({ ...base, resumeSessionId: id, profile: p }))).toThrow(
			"has settings that",
		);
	}
	const model = profile("p-native", { model: "opus" });
	expect(() => sh(lp({ ...base, native: true, profile: model }))).toThrow(
		"has settings that",
	);
});

/** Follows a launch on another machine. The test answers each status poll. */
function followRig() {
	const polls: ReturnType<typeof Promise.withResolvers<LaunchState>>[] = [];
	const state = (over: Partial<LaunchState>) =>
		({
			id: "l1",
			step: "waiting",
			agentId: null,
			updatedAt: 10,
			...over,
		}) as LaunchState;
	let answer = state({});
	const launches = new Launches({
		machineId: () => "here",
		machine: () => "here",
		acting: { run: async () => answer },
		events: { emit: () => {} },
		registry: {
			find: () => ({}),
			pool: {
				machineIdOf: () => "far",
				machines: () => [],
				launchRead: () => {
					const poll = Promise.withResolvers<LaunchState>();
					polls.push(poll);
					return poll.promise;
				},
			},
		},
		store: { metaByPrefix: () => [] },
		timing: { followMs: 1 },
	} as unknown as LaunchDeps);
	return {
		state,
		launch: (over: Partial<LaunchState>) => {
			answer = state(over);
			return launches.launch({ kind: "local" } as never, "far", {});
		},
		poll: async (n: number) => {
			await until(() => polls.length >= n);
			return polls[n - 1]!;
		},
		held: () => launches.get("far/l1")!,
		stop: () => launches.stopFollowing(),
	};
}

test("a late status reply does not move a finished remote launch back", async () => {
	const rig = followRig();
	try {
		await rig.launch({});
		const late = await rig.poll(1);
		await rig.launch({ step: "done", agentId: "a", updatedAt: 20 });
		late.resolve(rig.state({}));
		await Bun.sleep(20);
		expect(rig.held().step).toBe("done");
	} finally {
		rig.stop();
	}
});

test("a late poll failure does not show a finished remote launch as reconnecting", async () => {
	const rig = followRig();
	try {
		await rig.launch({});
		for (const n of [1, 2]) (await rig.poll(n)).reject(new Error("offline"));
		const late = await rig.poll(3);
		await rig.launch({ step: "done", agentId: "a", updatedAt: 20 });
		late.reject(new Error("offline"));
		await Bun.sleep(20);
		expect(rig.held().step).toBe("done");
		expect(rig.held().reconnecting).toBeUndefined();
	} finally {
		rig.stop();
	}
});

describe.skipIf(!HAS_TMUX)(
	"launching locally, resume, worktree, remote & HTTP",
	() => {
		test("resume pi, prompt delivery, durability, auth & worktree", async () => {
			const id = "11550000-0000-4000-8000-000000000987";
			const folder = join(HOME, ".pi/agent/sessions/-project");
			mkdirSync(folder, { recursive: true });
			const file = join(folder, `2026_${id}.jsonl`);
			writeFileSync(
				file,
				`${JSON.stringify({ type: "session", id, cwd: project })}\n`,
			);
			const params = lp({ harness: "pi", resumeSessionId: id });
			const launched = await sh(params);
			await wait(launched, "waiting");
			expect(resumedArgs.at(-1)).toEqual(["pi", "--session", file]);
			using exact = reg(launched, "pi", undefined, false, undefined, true);
			await exact.call("resume_key", { key: `pi:${id}`, file });
			expect((await wait(launched, "done")).agentId).toBe(exact.agent.id);
			await fail(sh({ ...params, nonce: nonce() }), "conflict");

			mode = "plain";
			const s = await lh(
				lp({
					cwd: "~/proj",
					shared: true,
					prompt: "fix bug",
					name: "login-fixer",
				}),
			);
			await wait(s, "waiting");
			using r = reg(s, "pi", "team-launch-session");
			st(r.agent, "idle");
			expect(await wait(s, "done")).toMatchObject({
				agentId: r.agent.id,
				sent: true,
				error: null,
			});
			expect([
				home.service.sharing.get(r.agent, home.service.sharing.homeOperator!)
					.shared,
				r.agent.name,
				sends.at(-1)!.body,
			]).toEqual([true, "login-fixer", expect.stringContaining("fix bug")]);

			const pDur = lp({ prompt: "only once" });
			const started = await lh(pDur);
			await wait(started, "waiting");
			const restarted = new Launches({ store: home.store } as LaunchDeps);
			expect(
				await restarted.readHere(VERIFIED, {
					op: "launch.receipt",
					nonce: pDur.nonce,
				}),
			).toMatchObject({ id: started.id, step: "failed", uncertain: true });
			kill(started.session);

			mode = "auth";
			expect(
				await wait(
					await lh(lp({ harness: "codex", prompt: "keep" })),
					"failed",
				),
			).toMatchObject({ nativeFallback: true, sent: false });

			mode = "plain";
			const repo = join(HOME, "repo");
			mkdirSync(repo, { recursive: true });
			git(repo, "init", "-q", "-b", "main");
			writeFileSync(join(repo, "a.txt"), "a");
			git(repo, "add", ".");
			git(repo, "commit", "-q", "-m", "one");
			const wt = await lh(
				lp({ cwd: repo, workspace: "worktree", branch: "feat/x" }),
			);
			const wtPath = join(HOME, "repo-feat-x");
			expect(wt.cwd).toBe(wtPath);
			using _r = reg(await wait(wt, "waiting", 8000));
			expect(git(wtPath, "rev-parse", "--abbrev-ref", "HEAD")).toBe("feat/x");
			await wait(wt, "done");

			// A subfolder that the base commit does not have is not in the worktree.
			mkdirSync(join(repo, "scratch"));
			const lost = await lh(
				lp({
					cwd: join(repo, "scratch"),
					workspace: "worktree",
					branch: "feat/y",
				}),
			);
			try {
				expect(await wait(lost, "failed", 8000)).toMatchObject({
					agentId: null,
					error: expect.stringContaining("scratch"),
				});
			} finally {
				kill(lost.session);
			}
		});

		test("a handoff starts a converted session, and a failed conversion starts nothing", () =>
			withEnv({ CLAUDE_CONFIG_DIR: join(root, "claude") }, async () => {
				const sid = "11550000-0000-4000-8000-000000000986";
				const folder = join(root, "claude/projects/-project");
				mkdirSync(folder, { recursive: true });
				writeFileSync(
					join(folder, `${sid}.jsonl`),
					`${JSON.stringify({
						type: "user",
						uuid: "u1",
						parentUuid: null,
						sessionId: sid,
						cwd: project,
						timestamp: "2027-01-01T00:00:00.000Z",
						message: { role: "user", content: "remember heron-42" },
					})}\n`,
				);
				const source = fed.agent(home, {
					harness: "claude",
					sessionId: sid,
					cwd: project,
				});
				const deps = (
					home.service.launches as unknown as { d: { convert?: unknown } }
				).d;
				const params = {
					harness: "pi",
					parentAgentId: source.agent.id,
					lineageKind: "handoff",
					convert: true,
					prompt: "go on",
				};
				expect(() => sh(lp({ ...params, parentAgentId: undefined }))).toThrow(
					"Cannot convert",
				);
				expect(() => sh(lp({ ...params, harness: "opencode" }))).toThrow(
					"Cannot convert",
				);
				const before = resumedArgs.length;
				deps.convert = () => Promise.reject(new Error("bad file"));
				const failed = await sh(lp(params));
				expect((await wait(failed, "failed")).error).toContain("bad file");
				expect(resumedArgs).toHaveLength(before);

				deps.convert = convertSession;
				const s = await sh(lp(params));
				await wait(s, "waiting");
				const [bin, flag, file] = resumedArgs.at(-1)!;
				expect([bin, flag]).toEqual(["pi", "--session"]);
				const written = readFileSync(file!, "utf8");
				expect(written).toContain("heron-42");
				const made = JSON.parse(written.split("\n")[0]!).id;
				using next = reg(s, "pi", made);
				st(next.agent, "idle");
				expect(await wait(s, "done")).toMatchObject({
					agentId: next.agent.id,
					sent: true,
				});
				expect(sends.at(-1)!.body).toContain("go on");
				expect(home.service.store.getLineage(next.agent.id)).toMatchObject({
					parentId: source.agent.id,
					kind: "handoff",
				});
				source.close();
			}));

		test("relay ACLs, partition follow, settings verification & HTTP launch SSE", async () => {
			const sign = async (params: unknown) =>
				phone.assert(
					(await relay.service.acting.options(
						USER,
						"agents.launch",
						{ machine: "home" },
						params,
					)) as { challenge: string },
					{ origin: originOf("relay") },
				);
			const remote = (params: unknown, assertion?: unknown) =>
				relay.service.launches.launch(USER, "home", params, assertion);
			await fail(
				home.service.launches.launch(
					{ kind: "agent", agentId: "pi:x" },
					null,
					lp(),
				),
				"forbidden",
			);

			mode = "plain";
			const cfgParams = lp({
				harness: "antigravity",
				model: "fixture-plan",
				effort: "high",
				prompt: "configured",
			});
			expect(
				await code(
					remote({ ...cfgParams, model: "modified" }, await sign(cfgParams)),
				),
			).not.toBe("ok");
			const sc = await remote(cfgParams, await sign(cfgParams));
			const hid = home.service.machineId;
			using rc = reg(
				await wait(sc.id.slice(hid.length + 1), "waiting"),
				"antigravity",
				"fixture-settings",
				true,
				{ model: "fixture-base", effort: "high" },
			);
			expect(resumedArgs.at(-1)).toEqual([
				"pulsar",
				"acp",
				"antigravity",
				"--model",
				"fixture-plan",
				"--effort",
				"high",
			]);
			try {
				tailnet.partition("relay", "home");
				await until(() => !!now(sc.id, relay).reconnecting, 10_000);
				rc.agent.model = "fixture-plan";
				st(rc.agent, "idle");
				await wait(sc.id.slice(hid.length + 1), "done");
				tailnet.heal("relay", "home");
				expect(await wait(sc.id, "done", 8000, relay)).toMatchObject({
					agentId: `${hid}/${rc.agent.id}`,
					sent: true,
				});
			} finally {
				tailnet.heal("relay", "home");
			}

			const http = new HttpTransport(home.service, {
				identity: new StaticIdentity(OWNER, "phone"),
				owner: OWNER,
				hosts: ["127.0.0.1"],
				port: 0,
				webRoot: null,
				hub: { coalesceMs: 30 },
			});
			await http.listen();
			const [httpBase, origin] = [
				`http://127.0.0.1:${http.port}`,
				`http://localhost:${http.port}`,
			];
			const key = await enrollPasskey(httpBase, { origin, label: "Mac" });
			const sse = await openSse(httpBase, { headers: { Origin: origin } });
			try {
				const hParams = lp();
				expect(
					(await post(httpBase, "/agents/launch", { params: hParams })).status,
				).toBe(401);
				const { token } = await startSession(httpBase, {
					origin,
					label: "Mac",
					key,
				});
				const lr = await postAs(
					httpBase,
					"/agents/launch",
					{ params: hParams },
					token,
				);
				expect(lr.status).toBe(200);
				await until(
					() =>
						sse.events.some(
							(e) => e.event === "launch" && e.data.id === lr.body.id,
						),
					5000,
				);
				await wait(lr.body.id as string, "waiting");
				kill(lr.body.session as string);
			} finally {
				await sse.close();
				await http.close();
			}
		});
	},
);
