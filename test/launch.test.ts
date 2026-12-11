import {
	afterAll,
	beforeAll,
	describe,
	expect,
	setDefaultTimeout,
	spyOn,
	test,
} from "bun:test";
import { execFileSync } from "node:child_process";
import {
	existsSync,
	mkdirSync,
	mkdtempSync,
	readFileSync,
	realpathSync,
	rmSync,
	symlinkSync,
	writeFileSync,
} from "node:fs";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { driverFor } from "../src/harnesses/index.ts";
import { StaticIdentity } from "../src/http/identity.ts";
import type {
	LaunchHarness,
	LaunchOptions,
	LaunchRefs,
	LaunchState,
} from "../src/http/wire.ts";
import {
	harnessCommand,
	LAUNCH_HARNESSES,
	type LaunchDeps,
	Launches,
	parseLaunchParams,
	parseProbe,
	piExtensionConfigured,
	terminalDialog,
} from "../src/service/launch.ts";
import { SessionHistory } from "../src/service/session-history.ts";
import { paneOf } from "../src/tmux.ts";
import { HttpTransport } from "../src/transport/http.ts";
import type { Agent } from "../src/types.ts";
import { createFedHarness, type FedNode as Node } from "./fed-harness.ts";
import { g } from "./git-repo.ts";
import {
	errorCodeOf as code,
	restoreEnv,
	until,
	withTempDir,
	writeFakeBin,
} from "./helpers.ts";
import {
	enrollPasskey,
	json,
	openSse,
	post,
	postAs,
	seedAgent,
	startSession,
} from "./http-harness.ts";

setDefaultTimeout(30_000);
const HAS_TMUX = Boolean(Bun.which("tmux"));
const SOCKET = `pulsar-launch-${process.pid}`;
const root = realpathSync(mkdtempSync(join(tmpdir(), "pulsar-launch-")));
const HOME = join(root, "home");
const FAKE = join(root, "fake-harness.sh");
const tmuxDir = mkdtempSync(join(tmpdir(), "plt-"));
const project = join(HOME, "proj");
const noWin = test.skipIf(process.platform === "win32");
const tmuxSuite = describe.skipIf(!HAS_TMUX);

let mode: "plain" | "trust" | "exit" | "auth" = "plain";
let logN = 0;
let nonceN = 0;
const logs: string[] = [];
const resumedArgs: string[][] = [];
const sends: { node: string; agentId: string; body: string }[] = [];

writeFileSync(
	FAKE,
	'#!/bin/sh\npwd -P > "$2.cwd"\n[ "$1" = exit ] && { echo "fake: no such thing"; exit 3; }\n[ "$1" = auth ] && { [ -n "$PULSAR_ACP_LAUNCH_AUTH" ] && : > "$PULSAR_ACP_LAUNCH_AUTH"; exit 3; }\n[ "$1" = trust ] && { echo "Do you trust the files in this folder?"; read answer; echo "trusted:$answer" >> "$2"; printf "\\033[2J\\033[H"; }\necho "fake harness ready"\nwhile read line; do echo "got:$line" >> "$2"; done\n',
);

const fed = createFedHarness("launch");
const { OWNER, USER, VERIFIED, tailnet, originOf } = fed;
const tmux = (...a: string[]) =>
	execFileSync("tmux", ["-L", SOCKET, ...a], { encoding: "utf8" });
const pane = (s: string, f: string) =>
	tmux("display-message", "-p", "-t", `=${s}:`, f).trim();
const kill = (s?: string | null) => {
	try {
		if (s) tmux("kill-session", "-t", `=${s}`);
	} catch {}
};
const sessions = (n: string) =>
	tmux("list-sessions", "-F", "#{session_name}")
		.split("\n")
		.filter((x) => x === n);
const git = (c: string, ...a: string[]) => g(c, ...a).trim();
const nonce = () => `test-nonce-${process.pid}-${nonceN++}`;
const lp = (o: Record<string, unknown> = {}) => ({
	nonce: nonce(),
	cwd: project,
	harness: "pi",
	workspace: "current",
	...o,
});
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
const spyRead = (h: LaunchHarness) =>
	spyOn(driverFor(h)!, "readSession").mockResolvedValue({
		cwd: project,
		lastSeen: Date.now(),
	});
const spyScan = (h: LaunchHarness) =>
	spyOn(driverFor(h)!.scan!, "sessions").mockReturnValue([]);
const hasH = (o: LaunchOptions, id: LaunchHarness) =>
	o.harnesses.find((h) => h.id === id);
const seed = (o: Parameters<typeof seedAgent>[1]) =>
	seedAgent(home.service, { cwd: project, ...o });

function initRepo(dir: string, ...branches: string[]) {
	mkdirSync(join(dir, "sub"), { recursive: true });
	git(dir, "init", "-q", "-b", "main");
	writeFileSync(join(dir, "sub", "a.txt"), "a");
	git(dir, "add", ".");
	git(dir, "commit", "-q", "-m", "one");
	for (const b of branches) git(dir, "branch", b);
}

function reg(
	s: LaunchState,
	h: LaunchHarness = "pi",
	sid?: string,
	acp = false,
	cfg?: { model: string; effort: string },
	keep = false,
) {
	const pid = Number(pane(s.session!, "#{pane_pid}"));
	const meta = acp
		? { acp: "1", acpResume: "1", ...(cfg && { acpEffort: cfg.effort }) }
		: undefined;
	const info = {
		harness: h,
		pid,
		cwd: s.cwd,
		...(sid && { sessionId: sid }),
		...(meta && { meta }),
		...(cfg && { model: cfg.model }),
	};
	const a = fed.agent(home, info, {
		autoInterrupt: false,
		onEmit: (ev, data) => {
			if (ev !== "push") return;
			const d = data as { text?: unknown; message: { id: string } };
			sends.push({
				node: home.name,
				agentId: a.agent.id,
				body: String(d.text ?? ""),
			});
			if (cfg)
				setTimeout(
					() => home.service.mailbox.ack(a.agent, d.message.id, "acp"),
					10,
				);
		},
	});
	return Object.assign(a, {
		[Symbol.dispose]: () => {
			a.close();
			if (!keep) kill(s.session);
		},
	});
}

const states = new Map<string, LaunchState[]>();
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
const hr = (r: Parameters<Launches["read"]>[2], m: string | null = null) =>
	home.service.launches.read(VERIFIED, m, r);
const st = (a: Agent, v: "idle" | "busy") =>
	home.service.registry.setStatus(a, v);
const fail = async (p: Promise<unknown>, exp = "bad_request") =>
	expect(await code(p)).toBe(exp);

let home: Node;
let relay: Node;
let phone: Awaited<ReturnType<typeof fed.enrollOn>>;
const oldHome = process.env.HOME;
const oldTmp = process.env.TMUX_TMPDIR;

beforeAll(async () => {
	mkdirSync(project, { recursive: true });
	mkdirSync(join(HOME, "bin"));
	for (const b of ["codex", "agy", "pulsar"])
		writeFakeBin(join(HOME, "bin"), b, "#!/bin/sh\n");
	writeFileSync(
		join(HOME, ".profile"),
		'PATH="$HOME/bin:$PATH"; export PATH\n',
	);
	process.env.HOME = HOME;
	process.env.TMUX_TMPDIR = tmuxDir;
	delete process.env.TMUX;
	tailnet.add("phone");
	const timing = {
		pollMs: 40,
		readyMs: 4000,
		terminalMs: 6000,
		quietPolls: 3,
		followMs: 60,
	};
	const launch = {
		tmux: { socket: SOCKET },
		shell: "/bin/sh",
		timing,
		command: (_h: unknown, args?: string[]) => {
			if (args) resumedArgs.push(args);
			if (args?.[0] === "codex")
				return `exec /bin/bash -c 'exec -a codex /bin/sh resume ${args[2]}'`;
			const log = join(root, `typed-${logN++}.txt`);
			writeFileSync(log, "");
			logs.push(log);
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
	for (const n of [home, relay])
		n.service.events.on("launch", (s) =>
			states.set(s.id, [...(states.get(s.id) ?? []), s]),
		);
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
	rmSync(root, { recursive: true, force: true });
	rmSync(tmuxDir, { recursive: true, force: true });
});

describe("launch params and commands", () => {
	const ok = {
		nonce: "abcdefgh12",
		cwd: "/w",
		harness: "claude",
		workspace: "current",
	};
	const runSh = (bin: string, c: string) =>
		execFileSync("/bin/sh", ["-c", c], {
			env: { PATH: bin },
			encoding: "utf8",
		});

	noWin("new launches prefer installed ACP and preserve native fallback", () =>
		withTempDir("launch-modes-", (bin) => {
			const entries = [
				["claude", "claude", "claude-agent-acp"],
				["codex", "codex", "codex-acp"],
				["opencode", "opencode", "opencode"],
				["pi", "pi", "pi-acp"],
				["antigravity", "agy", "agy"],
			] as const;
			for (const [, b] of entries)
				writeFakeBin(bin, b, `#!/bin/sh\nprintf '%s' '${b}'\n`);
			writeFakeBin(bin, "pulsar", '#!/bin/sh\nprintf \'%s %s\' "$1" "$2"\n');
			const run = (h: LaunchHarness) => runSh(bin, harnessCommand(h)).trim();
			for (const h of ["claude", "codex", "pi"] as const)
				expect(run(h)).toBe(h);
			for (const [id, b, acp] of entries) {
				if (b !== acp) writeFakeBin(bin, acp, "#!/bin/sh\n");
				expect(run(id)).toBe(`acp ${id}`);
			}
			rmSync(join(bin, "pulsar"));
			expect(run("opencode")).toBe("opencode");
			expect(run("antigravity")).toBe("agy");
			expect(harnessCommand("omp")).toBe("exec omp");
			expect(harnessCommand("antigravity", undefined, true)).toBe("exec agy");
			expect(harnessCommand("copilot")).toBe("exec pulsar acp copilot");
		}),
	);

	noWin(
		"a bundled extension accompanies only native pi and OMP launch args",
		() =>
			withTempDir("launch-ext-", (bin) => {
				const ext = "/a path/reader's extension.js";
				for (const c of ["pi", "omp", "pulsar"])
					writeFakeBin(bin, c, "#!/bin/sh\nprintf '%s\\n' \"$@\"\n");
				const cmd = (h: LaunchHarness, r?: string[], nat = false) =>
					runSh(bin, harnessCommand(h, r, nat, ext))
						.trimEnd()
						.split("\n");
				expect(cmd("pi")).toEqual(["--extension", ext]);
				expect(cmd("omp", ["omp", "--session", "existing"])).toEqual([
					"--session",
					"existing",
					"--extension",
					ext,
				]);
				writeFakeBin(bin, "pi-acp", "#!/bin/sh\n");
				expect(cmd("pi")).toEqual(["acp", "pi"]);
				expect(cmd("pi", undefined, true)).toEqual(["--extension", ext]);
			}),
	);

	test("pi's project and user settings identify only the actual Pulsar package or extension", () =>
		withTempDir("pi-launch-packages-", async (dir) => {
			const dirs = [".pi", "agent", "pulsar-unrelated", "version"];
			for (const n of dirs) mkdirSync(join(dir, n));
			const [projDir, agDir, other, pulsar] = dirs.map((n) => join(dir, n));
			const ext = join(pulsar!, "extension.js");
			writeFileSync(ext, "");
			writeFileSync(join(other!, "package.json"), '{"name":"unrelated"}');
			writeFileSync(join(pulsar!, "package.json"), '{"name":"pulsar"}');
			const cfg = async (proj: object, ag: object, exp: boolean) => {
				writeFileSync(join(projDir!, "settings.json"), JSON.stringify(proj));
				writeFileSync(join(agDir!, "settings.json"), JSON.stringify(ag));
				expect(await piExtensionConfigured([projDir!, agDir!], ext)).toBe(exp);
			};
			const src = (s: string, e?: string[]) => ({
				packages: [{ source: s, extensions: [] }],
				...(e && { extensions: e }),
			});
			const un = { packages: ["npm:pulsar-unrelated@1.0.0"] };
			await cfg(src("../pulsar-unrelated", [`!${ext}.unrelated`]), un, false);
			await cfg({ extensions: [`!${ext}`] }, un, true);
			await cfg({}, { packages: ["../version"] }, true);
			await cfg(src("../version"), {}, true);
			await cfg({ extensions: ["../version/extension.js"] }, {}, true);
		}));

	test("params are checked as they arrive", () => {
		const P = (o: Record<string, unknown> = {}) =>
			parseLaunchParams({ ...ok, ...o });
		const bad = (x: unknown) =>
			expect(() => parseLaunchParams(x)).toThrow(/launch:/);
		const badO = (o: Record<string, unknown>) => bad({ ...ok, ...o });
		expect(P()).toEqual(ok as never);
		expect(P({ cwd: "~/x", prompt: "  " })).toEqual({
			...ok,
			cwd: "~/x",
		} as never);
		const cfgP = P({
			harness: "antigravity",
			model: "vendor/model",
			effort: "high",
		});
		expect(cfgP).toMatchObject({ model: "vendor/model", effort: "high" });
		expect(() => P({ harness: "omp", model: "vendor/model" })).toThrow(
			"require a managed ACP launch",
		);
		const resP = {
			harness: "antigravity",
			resumeSessionId: "old",
			effort: "high",
		};
		expect(() => P(resP)).toThrow("Cannot resume");
		bad(null);
		bad([]);
		badO({ extra: 1 });
		badO({ nonce: "x" });
		badO({ cwd: "relative/path" });
		badO({ harness: "bash" });
		badO({ harness: "claude --dangerously-skip-permissions" });
		badO({ workspace: "elsewhere" });
		badO({ branch: "x" });
		badO({ workspace: "worktree", branch: "-f" });
		badO({ workspace: "worktree", base: "--upload-pack=x" });
		badO({ prompt: 5 });
	});

	test("dialogs the terminal shows", () => {
		for (const [t, exp] of [
			["Do you trust the files in this folder?", "folder trust"],
			[
				"Quick safety check: Is this a project you created or one you trust?",
				"folder trust",
			],
			["> ready", null],
			[`Do you trust this folder?${"\n".repeat(49)}`, "folder trust"],
			[`Do you trust this folder?\n${"line\n".repeat(40)}> ready`, null],
		] as const)
			expect(terminalDialog(t)).toBe(exp);
	});
});

tmuxSuite("launching on this node", () => {
	test("an archived native session resumes once, by exact ID and workspace", async () => {
		using scan = spyScan("antigravity");
		const id = "66220000-0000-4000-8000-000000000001";
		const dir = join(HOME, ".gemini/antigravity-cli/conversations");
		mkdirSync(dir, { recursive: true });
		const { DatabaseSync: Db } = createRequire(import.meta.url)(
			"node:sqlite",
		) as typeof import("node:sqlite");
		const d1 = new Db(join(dir, `${id}.db`));
		d1.exec("CREATE TABLE trajectory_meta(cascade_id TEXT)");
		d1.prepare("INSERT INTO trajectory_meta VALUES (?)").run(id);
		d1.close();
		const d2 = new Db(join(dir, "../conversation_summaries.db"));
		d2.exec(
			"CREATE TABLE conversation_summaries(conversation_id TEXT, workspace_uris TEXT, title TEXT, last_modified_time TEXT)",
		);
		const ws = JSON.stringify([`file://${project}`]);
		d2.prepare(
			"INSERT INTO conversation_summaries VALUES (?, ?, 'Saved', ?)",
		).run(id, ws, new Date().toISOString());
		d2.close();

		const row = (
			sessionId: string,
			cwd: string | null,
			status: "idle" | "unknown" = "unknown",
			meta = {},
		) => [
			{
				harness: "antigravity" as const,
				sessionId,
				pid: 123,
				cwd,
				status,
				meta,
			},
		];
		const params = lp({ harness: "antigravity", resumeSessionId: id });
		await fail(sh({ ...params, cwd: HOME }));
		for (const r of [
			row(id, project, "idle"),
			row("pid:123", project),
			row("pid:123", HOME),
			row("pid:123", null),
		]) {
			scan.mockReturnValueOnce(r);
			await fail(sh(params), "conflict");
		}
		scan.mockReturnValueOnce(
			row("pid:123", project, "unknown", { foreignAntigravityStore: "1" }),
		);
		const s = await sh(params);
		await wait(s, "waiting");
		expect(resumedArgs.at(-1)).toEqual(["agy", "--conversation", id]);
		const dup = await sh({ ...params, nonce: nonce() });
		await wait(dup, "failed");
		expect(dup.session).toBe(s.session);
		using exact = reg(s, "antigravity", id, false, undefined, true);
		expect((await wait(s, "done")).agentId).toBe(exact.agent.id);
		await fail(sh({ ...params, nonce: nonce() }), "conflict");
	});

	test.each(["pi", "omp"] as const)(
		"an archived %s session binds the resumed pane to its exact host session",
		async (h) => {
			const id =
				h === "pi"
					? "11550000-0000-4000-8000-000000000987"
					: "11550000-0000-4000-8000-000000000988";
			const folder = join(HOME, `.${h}`, "agent/sessions/-project");
			mkdirSync(folder, { recursive: true });
			const file = join(folder, `2026_${id}.jsonl`);
			writeFileSync(
				file,
				`${JSON.stringify({ type: "session", id, cwd: project })}\n`,
			);
			const params = lp({ harness: h, resumeSessionId: id });
			const launched = await sh(params);
			await wait(launched, "waiting");
			expect(resumedArgs.at(-1)).toEqual([h, "--session", file]);
			using exact = reg(launched, h, undefined, false, undefined, true);
			await exact.call("resume_key", { key: `${h}:decoy` });
			expect(now(launched.id).agentId).toBeNull();
			await exact.call("resume_key", { key: `${h}:${id}`, file });
			expect((await wait(launched, "done")).agentId).toBe(exact.agent.id);
			await fail(sh({ ...params, nonce: nonce() }), "conflict");
		},
	);

	test("Codex confirms a newly loaded exact thread without a registered MCP or ownership of the server", async () => {
		const id = "12450000-0000-4000-8000-000000000999";
		using _saved = spyRead("codex");
		const nr = driverFor("codex")!.nativeResume!;
		using loaded = spyOn(nr, "loaded").mockResolvedValue("idle");
		const params = lp({ harness: "codex", resumeSessionId: id });
		await fail(sh(params), "conflict");
		writeFileSync(join(project, "resume"), "while read line; do :; done\n");
		loaded.mockResolvedValueOnce(null);
		const done = await wait(await sh(params), "done");
		const live = home.service.registry.get(`codex:${id}`)!;
		expect(done.agentId).toBe(live.id);
		expect(live.registered).toBe(false);
		expect(live.pid).toEqual(expect.any(Number));
		expect(live.meta.sessionFrom).toBe("native-resume");
		expect(live.meta.tmux).toBeUndefined();
		expect(await paneOf(live, { socket: SOCKET })).toBeNull();
	});

	test("OpenCode can confirm its exact tab in the launched pane without taking control of its shared service", async () => {
		const id = "ses_ArchivedTerminal123";
		using _saved = spyRead("opencode");
		using _scan = spyScan("opencode");
		const started = await sh(lp({ harness: "opencode", resumeSessionId: id }));
		await wait(started, "waiting");
		const tuiPid = pane(started.session!, "#{pane_pid}");
		const exact = seed({
			harness: "opencode",
			sessionId: id,
			status: "idle",
			meta: { sessionFrom: "tab", tuiPid },
		});
		expect((await wait(started, "done")).agentId).toBe(exact.id);
		expect(exact.meta.tmux).toBeUndefined();
	});

	test("the login shell passes an opaque provider session id as one literal argument", () => {
		const id = "space and 'quotes' + $(uname) + `pwd`";
		const cmd = harnessCommand("cursor", ["/usr/bin/printf", "%s", id]);
		expect(execFileSync("/bin/sh", ["-c", cmd], { encoding: "utf8" })).toBe(id);
	});

	test("an ACP archive uses only its negotiated provider's exact resume command", async () => {
		const id = "space and 'quote/subsession";
		const history = new SessionHistory(home.store, home.name);
		const key = home.service.registry.agentId("cursor", id, null);
		const orig = seed({
			harness: "cursor",
			sessionId: id,
			branch: null,
			meta: { acp: "1" },
		});
		orig.status = "gone";
		const params = lp({ harness: "cursor", resumeSessionId: id });
		history.remember(orig);
		await fail(sh(params));
		orig.meta.acpResume = "1";
		history.remember(orig);
		const s = await sh(params);
		await wait(s, "waiting");
		const lastArgs = resumedArgs.at(-1);
		expect(lastArgs).toEqual(["pulsar", "acp", "cursor", "--resume", id]);
		using _wrong = reg(s, "cursor", "fresh", true, undefined, true);
		await sleep(120);
		expect(now(s.id).agentId).toBeNull();
		using _exact = reg(s, "cursor", id, true, undefined, true);
		expect((await wait(s, "done")).agentId).toBe(key);
	});

	test("starts in tmux, waits until ready, then sends the first message", async () => {
		mode = "plain";
		const before = sends.length;
		const p0 = lp({
			cwd: "~/proj",
			shared: true,
			prompt: "fix the login bug",
			name: "login-fixer",
		});
		const s = await lh(p0);
		expect(s.cwd).toBe(project);
		expect(s.session).toMatch(/^pulsar-/);
		await wait(s, "waiting");
		const cwdLog = `${logs.at(-1)!}.cwd`;
		const wrote = () =>
			existsSync(cwdLog) && !!readFileSync(cwdLog, "utf8").trim();
		await until(wrote, 5000);
		expect(readFileSync(cwdLog, "utf8").trim()).toBe(project);
		await sleep(300);
		expect(sends.length).toBe(before);
		using r = reg(s, "pi", "team-launch-session");
		const { agent } = r;
		st(agent, "busy");
		await sleep(300);
		expect(now(s.id).step).toBe("waiting");
		expect(sends.length).toBe(before);
		st(agent, "idle");
		const done = await wait(s, "done");
		const hs = home.service;
		expect(hs.sharing.get(agent, hs.sharing.homeOperator!).shared).toBe(true);
		expect(done).toMatchObject({ agentId: agent.id, sent: true, error: null });
		const last = sends.at(-1)!;
		expect(last).toMatchObject({ node: "home", agentId: agent.id });
		expect(last.body).toContain("fix the login bug");
		expect(last.body).toContain("human operator");
		const p = pane(s.session!, "#{pane_id}");
		expect(agent.meta.tmux).toBe(p);
		expect((await hs.app.agent(VERIFIED, agent.id)).tmux).toBe(p);
		expect(agent.name).toBe("login-fixer");
		expect(hs.interest.has(agent.id)).toBe(true);
		const steps = states.get(s.id)!.map((x) => x.step);
		expect(steps[0]).toBe("starting");
		expect(steps).toContain("waiting");
		expect(steps.at(-1)).toBe("done");
		const q =
			"SELECT ok, target FROM audit WHERE op = 'agents.launch.result' ORDER BY id DESC LIMIT 1";
		expect(home.store.db.prepare(q).get()).toEqual({ ok: 1, target: agent.id });
	});

	test("a durable launch receipt prevents another pane after a home restart", async () => {
		mode = "plain";
		const p = lp({ prompt: "only once" });
		const started = await lh(p);
		await wait(started, "waiting");
		const restarted = new Launches({ store: home.store } as LaunchDeps);
		const rec = await restarted.readHere(VERIFIED, {
			op: "launch.receipt",
			nonce: p.nonce,
		});
		const exp = {
			id: started.id,
			step: "failed",
			uncertain: true,
			session: started.session,
		};
		expect(rec).toMatchObject(exp);
		expect(rec).toEqual(await restarted.start(VERIFIED, p));
		expect(() =>
			restarted.start(VERIFIED, { ...p, prompt: "different" }),
		).toThrow("different launch");
		expect(sessions(started.session!)).toHaveLength(1);
		kill(started.session);
		await wait(started, "failed");
		expect(await restarted.start(VERIFIED, p)).toMatchObject({
			id: started.id,
			step: "failed",
		});
	});

	test("managed auth failures only offer a verified native alternative and never send automatically", async () => {
		mode = "auth";
		const prompt = "keep this draft";
		const p = lp({ harness: "codex", prompt });
		for (const harness of ["codex", "antigravity"] as const) {
			const s = await lh({ ...p, nonce: nonce(), harness });
			expect(await wait(s, "failed")).toMatchObject({
				nativeFallback: true,
				sent: false,
			});
		}
		expect(sends.some((x) => x.body.includes(prompt))).toBe(false);
		const failed = await wait(
			await lh({ ...p, nonce: nonce(), harness: "copilot" }),
			"failed",
		);
		expect(failed.nativeFallback).toBeUndefined();
		expect(failed.error).toContain("needs sign-in");

		mode = "plain";
		const native = await wait(
			await lh({ ...p, nonce: nonce(), native: true }),
			"waiting",
		);
		using r = reg(native, "codex");
		st(r.agent, "idle");
		await wait(native, "done");
		expect(sends.filter((x) => x.body.includes(prompt))).toHaveLength(1);
	});

	test("a repeated press starts nothing new", async () => {
		mode = "plain";
		const p = lp();
		const [a, b] = [await lh(p), await lh(p)];
		expect(b.id).toBe(a.id);
		await wait(a, "waiting");
		expect(sessions(a.session!).length).toBe(1);
		kill(a.session);
		await wait(a, "failed");
	});

	test("a folder-trust dialog waits for the terminal, then the message goes", async () => {
		mode = "trust";
		const before = sends.length;
		const s = await lh(lp({ prompt: "hello" }));
		const term = await wait(s, "terminal");
		expect(term.detail).toBe("Waiting in the terminal: folder trust");
		using r = reg(s);
		st(r.agent, "idle");
		await sleep(300);
		expect(now(s.id).step).toBe("terminal");
		expect(sends.length).toBe(before);
		tmux("send-keys", "-t", `=${s.session}:`, "-l", "y");
		tmux("send-keys", "-t", `=${s.session}:`, "Enter");
		await wait(s, "done");
		expect(sends.at(-1)?.body).toContain("hello");
		expect(readFileSync(logs.at(-1)!, "utf8")).toContain("trusted:y");
	});

	test("a harness that exits fails the launch, with what it said", async () => {
		mode = "exit";
		const f = await wait(await lh(lp({ prompt: "x" })), "failed");
		expect(f.error).toMatch(/^pi exited/);
		expect(f.sent).toBe(false);
	});

	test("an agent that never connects fails after the ready time; nothing is sent", async () => {
		mode = "plain";
		const before = sends.length;
		const s = await lh(lp({ prompt: "x" }));
		const f = await wait(s, "failed", 8000);
		expect(f.error).toContain("didn't connect to Pulsar");
		expect(sends.length).toBe(before);
		kill(s.session);
	});

	test("a new worktree on a new branch, from a base", async () => {
		mode = "plain";
		const repo = join(HOME, "repo");
		const sub = join(repo, "sub");
		initRepo(repo, "base-branch");
		const refs = (await hr({ op: "launch.refs", cwd: sub })) as LaunchRefs;
		expect(refs.root).toBe(repo);
		expect(refs.current).toBe("main");
		const names = refs.branches.map((b) => b.name).sort();
		expect(names).toEqual(["base-branch", "main"]);

		const s = await lh(
			lp({
				cwd: sub,
				workspace: "worktree",
				branch: "feat/x",
				base: "base-branch",
			}),
		);
		const path = join(HOME, "repo-feat-x");
		expect(s.step).toBe("worktree");
		expect(s.cwd).toBe(join(path, "sub"));
		expect(s.branch).toBe("feat/x");
		const waiting = await wait(s, "waiting", 8000);
		expect(existsSync(join(path, "sub", "a.txt"))).toBe(true);
		expect(git(path, "rev-parse", "--abbrev-ref", "HEAD")).toBe("feat/x");
		{
			using _r = reg(waiting);
			await wait(s, "done");
		}
		const wtFail = (o: Record<string, unknown>) =>
			fail(lh(lp({ cwd: repo, workspace: "worktree", ...o })));
		await wtFail({ branch: "feat/x" });
		await wtFail({ branch: "bad..name" });
		await wtFail({ base: "no-such-branch" });
		await wtFail({ cwd: project });
	});

	test("an agent Pulsar can't push to gets no message; the launch says so", async () => {
		mode = "plain";
		const before = sends.length;
		const s = await lh(lp({ prompt: "x" }));
		await wait(s, "waiting");
		const pid = Number(pane(s.session!, "#{pane_pid}"));
		const agent = seed({
			sessionId: `scan-${pid}`,
			pid,
			project: "proj",
			branch: null,
			status: "idle",
		});
		expect(agent.reach).toBe("pull");
		const f = await wait(s, "failed", 8000);
		expect(f.error).toContain("can't reach its session");
		expect(sends.length).toBe(before);
		home.service.registry.markGone(agent);
		kill(s.session);
	});

	test("a folder reached through a symlink: the worktree lands next to the real repo", async () => {
		mode = "plain";
		const repo = join(HOME, "repo2");
		initRepo(repo);
		const link = join(root, "linked-repo");
		symlinkSync(repo, link);
		const s = await lh(
			lp({ cwd: join(link, "sub"), workspace: "worktree", branch: "via-link" }),
		);
		expect(s.cwd).toBe(join(HOME, "repo2-via-link", "sub"));
		await wait(s, "waiting", 8000);
		expect(existsSync(join(HOME, "repo2-via-link", "sub", "a.txt"))).toBe(true);
		kill(s.session);
	});

	test("two presses at once start one launch", async () => {
		mode = "plain";
		const p = lp();
		const [a, b] = await Promise.all([lh(p), lh(p)]);
		expect(b.id).toBe(a.id);
		await wait(a, "waiting");
		kill(a.session);
	});

	test("a missing folder is refused before anything starts", async () => {
		await fail(lh(lp({ cwd: join(HOME, "nope") })), "not_found");
	});
});

describe("the installed-harness probe", () => {
	function fakeShell(dir: string) {
		const bin = join(dir, "bin");
		mkdirSync(bin);
		for (const b of ["claude", "codex", "codex-acp", "pulsar"])
			writeFakeBin(bin, b, "#!/bin/sh\n");
		const [count, slow] = [join(dir, "runs"), join(dir, "slow")];
		writeFileSync(count, "");
		const body = `#!/bin/sh\necho run >> '${count}'\n[ -s '${slow}' ] && { d=$(cat '${slow}'); [ "$d" = timeout ] && exec sleep 20; sleep "$d"; }\necho "Welcome back!"\necho "rc: compinit: insecure directories" >&2\nprintf '\\033]1337;RemoteHost=me@mac\\007\\033]1337;CurrentDir=/Users/me\\007\\033[?2004h'\nPATH='${bin}:/usr/bin:/bin'; export PATH\nshift\nexec /bin/sh -c "$1"\n`;
		return {
			sh: writeFakeBin(dir, "fake-sh", body),
			slow,
			runs: () =>
				readFileSync(count, "utf8").split("\n").filter(Boolean).length,
		};
	}
	const bins: LaunchHarness[] = ["claude", "codex"];
	const installed = (o: LaunchOptions) =>
		o.harnesses.filter((h) => h.installed).map((h) => h.id);
	const expectBins = (o: LaunchOptions, checked = true) => {
		expect(o.checked).toBe(checked);
		expect(installed(o)).toEqual(checked ? bins : []);
	};
	const probeTest = (
		name: string,
		timing: Record<string, number>,
		fn: (l: Launches, f: ReturnType<typeof fakeShell>) => Promise<void>,
	) =>
		noWin(name, () =>
			withTempDir("probe-", (dir) => {
				const f = fakeShell(dir);
				const deps = {
					registry: { all: () => [], pool: null },
					machineId: () => "m1",
					machine: () => "m1",
					shell: f.sh,
					timing,
				};
				return fn(new Launches(deps as unknown as LaunchDeps), f);
			}),
		);

	probeTest(
		"escape codes, a banner and stderr noise hide no harness",
		{},
		async (l) => {
			const o = await l.options();
			expectBins(o);
			expect(hasH(o, "claude")?.mode).toBe("native");
			expect(hasH(o, "codex")?.mode).toBe("acp");
		},
	);

	test("the marked lines are read anywhere in the output, escapes stripped", () => {
		const out =
			"\x1b]1337;RemoteHost=a@b\x07\x1b]1337;CurrentDir=/x\x1b\\PULSAR_BIN:claude:/u/bin/claude\n\x1b[1mPULSAR_BIN:pi:/u/bin/pi\x1b[0m\nPULSAR_BIN:omp:alias omp=x\n/u/bin/codex\n";
		expect([...parseProbe(out)]).toEqual(["claude", "pi"]);
	});

	probeTest(
		"a slow login shell: reads say not checked yet, then its answer is kept",
		{ probeMs: 5000, probeWaitMs: 200 },
		async (l, f) => {
			writeFileSync(f.slow, "1");
			expectBins(await l.options(), false);
			await until(async () => (await l.options()).checked === true, 4000);
			expect(installed(await l.options())).toEqual(bins);
			expect(f.runs()).toBe(1);
		},
	);

	probeTest(
		"a probe that timed out is not kept; the next read asks again",
		{ probeMs: 1500, probeWaitMs: 3000 },
		async (l, f) => {
			writeFileSync(f.slow, "timeout");
			expect((await l.options()).checked).toBe(false);
			writeFileSync(f.slow, "");
			expectBins(await l.options());
			expect(f.runs()).toBe(2);
			await l.options();
			expect(f.runs()).toBe(2);
		},
	);

	probeTest(
		"reads at the same time share one login shell",
		{},
		async (l, f) => {
			for (const o of await Promise.all([
				l.options(),
				l.options(),
				l.options(),
			]))
				expect(installed(o)).toEqual(bins);
			expect(f.runs()).toBe(1);
		},
	);
});

test("a relay drops expired launches after it stops following them", async () => {
	const launches = relay.service.launches;
	const old = Date.now() - 24 * 3600_000;
	const map = new Map<string, LaunchState>();
	const reply = spyOn(home.service.launches, "readHere").mockImplementation(
		async (_p, req) => (req.op === "launch.status" ? map.get(req.id) : null),
	);
	const stub = {
		machineId: home.service.machineId,
		machine: "home",
		harness: "codex" as const,
		cwd: project,
		branch: null,
		detail: null,
		error: null,
		agentId: null,
		session: null,
		prompt: false,
		sent: false,
	};
	const read = (id: string, step: LaunchState["step"], t: number) => {
		map.set(id, { ...stub, id, step, startedAt: t, updatedAt: t });
		return launches.read(USER, "home", {
			op: "launch.status",
			id,
		}) as Promise<LaunchState>;
	};
	try {
		const done = await read("l-expired", "done", old);
		const active = await read("l-active", "waiting", old);
		expect(launches.get(done.id)).toBeNull();
		const fresh = await read("l-fresh", "done", Date.now());
		expect(launches.get(active.id)).toEqual(active);
		launches.stopFollowing();
		await read("l-next", "done", Date.now());
		expect(launches.get(active.id)).toBeNull();
		expect(launches.get(fresh.id)).toEqual(fresh);
	} finally {
		launches.stopFollowing();
		reply.mockRestore();
	}
});

describe("this machine by name", () => {
	test("its name (any case, with a domain) reads and launches here, like its id", async () => {
		for (const m of [
			home.service.machineId,
			"home",
			"HOME",
			"home.tail-fake.ts.net",
		]) {
			const o = (await hr({ op: "launch.options" }, m)) as LaunchOptions;
			expect(o.machineId).toBe(home.service.machineId);
			const r = (await hr(
				{ op: "launch.refs", cwd: project },
				m,
			)) as LaunchRefs;
			expect(r.root).toBeNull();
		}
		await fail(hr({ op: "launch.options" }, "elsewhere"), "not_found");
		if (!HAS_TMUX) return;
		mode = "plain";
		const s = await lh(lp(), "HOME");
		expect(s.machineId).toBe(home.service.machineId);
		expect(s.id.includes("/")).toBe(false);
		await wait(s, "waiting");
		kill(s.session);
	});
});

describe("who may launch", () => {
	test("only the operator with a passkey session; agents and the terminal never", async () => {
		const l = home.service.launches;
		await fail(l.launch(USER, null, lp()), "session_required");
		await fail(
			l.launch({ kind: "agent", agentId: "pi:x" }, null, lp()),
			"forbidden",
		);
		await fail(l.launch({ kind: "terminal" }, null, lp()), "forbidden");
		await fail(
			l.read({ kind: "terminal" }, null, { op: "launch.options" }),
			"forbidden",
		);
	});

	noWin(
		"options list folders agents used and harnesses a login shell finds",
		async () => {
			const cwd = join(HOME, "options-project");
			mkdirSync(cwd);
			seed({ sessionId: "options-project", cwd });
			const o = (await hr({ op: "launch.options" })) as LaunchOptions;
			expect(o.machine).toBe("home");
			expect(o.home).toBe(HOME);
			expect(o.projects.some((x) => x.path === cwd)).toBe(true);
			expect(o.harnesses.map((h) => h.id)).toEqual(
				Object.keys(LAUNCH_HARNESSES) as LaunchHarness[],
			);
			expect(hasH(o, "codex")?.installed).toBe(true);
			expect(hasH(o, "antigravity")?.installed).toBe(true);
		},
	);
});

tmuxSuite("launching on another machine", () => {
	const sign = async (params: unknown) => {
		const opts = (await relay.service.acting.options(
			USER,
			"agents.launch",
			{ machine: "home" },
			params,
		)) as { challenge: string };
		return phone.assert(opts, { origin: originOf("relay") });
	};
	const remote = (params: unknown, assertion?: unknown) =>
		relay.service.launches.launch(USER, "home", params, assertion);
	const rRead = (req: Parameters<Launches["read"]>[2]) =>
		relay.service.launches.read(USER, "home", req);
	const splitId = (s: LaunchState) => {
		const hid = home.service.machineId;
		expect(s.id.startsWith(`${hid}/`)).toBe(true);
		return { hid, localId: s.id.slice(hid.length + 1) };
	};

	test("the home node verifies and runs it; the relay follows its steps", async () => {
		mode = "plain";
		const params = lp({ prompt: "remote hello" });
		const s = await remote(params, await sign(params));
		const { hid, localId } = splitId(s);
		const waiting = await wait(localId, "waiting");
		using r = reg(waiting);
		const { agent } = r;
		try {
			tailnet.partition("relay", "home");
			await until(() => !!now(s.id, relay).reconnecting, 10_000);
			expect(now(s.id, relay).step).not.toBe("failed");
			st(agent, "idle");
			await wait(localId, "done");
			tailnet.heal("relay", "home");
			const relDone = await wait(s.id, "done", 8000, relay);
			expect(relDone.agentId).toBe(`${hid}/${agent.id}`);
			expect(sends.at(-1)).toMatchObject({ node: "home", agentId: agent.id });
			expect(sends.at(-1)!.body).toContain("remote hello");
			expect(relay.service.registry.find(`${hid}/${agent.id}`)).toBeDefined();
			expect(relay.service.interest.has(`${hid}/${agent.id}`)).toBe(true);
			expect(home.service.interest.has(agent.id)).toBe(true);
			expect(states.get(s.id)!.at(-1)!.step).toBe("done");
			const opt = (await rRead({ op: "launch.options" })) as LaunchOptions;
			expect(opt.machine).toBe("home");
			const stRes = (await rRead({
				op: "launch.status",
				id: localId,
			})) as LaunchState;
			expect(stRes.id).toBe(s.id);
			const rec = await rRead({ op: "launch.receipt", nonce: params.nonce });
			expect(rec).toMatchObject({ id: s.id, step: "done", sent: true });
			expect(sends.filter((x) => x.agentId === agent.id)).toHaveLength(1);
		} finally {
			tailnet.heal("relay", "home");
		}
	});

	test("configured launch waits for the exact settings on the signed target machine", async () => {
		mode = "plain";
		const prompt = "settings on first remote prompt";
		const params = lp({
			harness: "antigravity",
			model: "fixture-plan",
			effort: "high",
			prompt,
		});
		const bad = { ...params, model: "modified" };
		expect(await code(remote(bad, await sign(params)))).not.toBe("ok");
		const s = await remote(params, await sign(params));
		const { hid, localId } = splitId(s);
		const target = await wait(localId, "waiting");
		const args = [
			"pulsar",
			"acp",
			"antigravity",
			"--model",
			"fixture-plan",
			"--effort",
			"high",
		];
		expect(resumedArgs.at(-1)).toEqual(args);
		const cfg = { model: "fixture-base", effort: "high" };
		using r = reg(target, "antigravity", "fixture-settings", true, cfg);
		const { agent } = r;
		st(agent, "idle");
		await until(() => now(localId).agentId === agent.id, 5000);
		expect(sends.some((x) => x.agentId === agent.id)).toBe(false);
		agent.model = "fixture-plan";
		const done = await wait(s.id, "done", 8000, relay);
		expect(done).toMatchObject({ agentId: `${hid}/${agent.id}`, sent: true });
		const hit = sends.filter((x) => x.agentId === agent.id);
		expect(hit).toHaveLength(1);
		expect(hit[0]).toMatchObject({ node: "home" });
		expect(hit[0]!.body).toContain(prompt);
	});

	test("malformed params are refused at the home node, signed or not", async () => {
		const bad = lp({ cwd: "relative" });
		await fail(remote(bad, await sign(bad)));
		const evil = { ...bad, cwd: project, harness: "pi; rm -rf /" };
		await fail(remote(evil, await sign(evil)));
		await fail(remote({ ...bad, cwd: project }), "session_required");
	});
});

tmuxSuite("over HTTP", () => {
	let http: HttpTransport;
	let base: string;
	let origin: string;
	let key: Awaited<ReturnType<typeof enrollPasskey>>;

	beforeAll(async () => {
		http = new HttpTransport(home.service, {
			identity: new StaticIdentity(OWNER, "phone"),
			owner: OWNER,
			hosts: ["127.0.0.1"],
			port: 0,
			webRoot: null,
			hub: { coalesceMs: 30 },
		});
		await http.listen();
		base = `http://127.0.0.1:${http.port}`;
		origin = `http://localhost:${http.port}`;
		key = await enrollPasskey(base, { origin, label: "Mac" });
	});
	afterAll(() => http.close());

	test("routes, the session gate, and launch events on the stream", async () => {
		mode = "plain";
		const g = <T = LaunchOptions>(p: string) => json<T>(base, p);
		const pL = <T = LaunchState>(b: unknown, t?: string) =>
			t
				? postAs<T>(base, "/agents/launch", b, t)
				: post<T>(base, "/agents/launch", b);
		const h = await g<{ features: string[] }>("/hello");
		expect(h.body.features).toContain("launch");
		const mid = home.service.machineId;
		const opts = await g(`/machines/${mid}/projects`);
		expect(opts.status).toBe(200);
		expect(opts.body.machine).toBe("home");
		const refs = await g<LaunchRefs>(
			`/machines/home/refs?cwd=${encodeURIComponent(join(HOME, "repo"))}`,
		);
		expect(refs.body.current).toBe("main");
		expect((await g("/machines/nowhere/projects")).status).toBe(404);
		for (const m of [mid, "home", "HOME", "home.tail-fake.ts.net", "local"]) {
			const r = await g(`/machines/${m}/projects`);
			expect(r.status).toBe(200);
			expect(r.body).toMatchObject({ machineId: mid, checked: true });
			expect(hasH(r.body, "codex")?.installed).toBe(true);
		}

		const sse = await openSse(base, { headers: { Origin: origin } });
		try {
			const params = lp();
			const ref = await pL<{ error: { code: string } }>({ params });
			expect(ref.status).toBe(401);
			expect(ref.body.error.code).toBe("session_required");

			const { token } = await startSession(base, { origin, label: "Mac", key });
			const bad = await pL({ params: { ...params, harness: "sh" } }, token);
			expect(bad.status).toBe(400);
			const r = await pL({ params }, token);
			expect(r.status).toBe(200);
			const hasEv = () =>
				sse.events.some((e) => e.event === "launch" && e.data.id === r.body.id);
			await until(hasEv, 5000);
			const got = await g<LaunchState>(`/launches/${r.body.id}`);
			expect(got.body.id).toBe(r.body.id);
			type Rec = { launch: LaunchState | null };
			const rec = await g<Rec>(`/launches/receipt?nonce=${params.nonce}`);
			expect(rec.body.launch?.id).toBe(r.body.id);
			const miss = await g<Rec>("/launches/receipt?nonce=missing-request");
			expect(miss.body.launch).toBeNull();
			expect((await g("/launches/nope")).status).toBe(404);
			await wait(r.body.id, "waiting");
			kill(r.body.session);
		} finally {
			await sse.close();
		}
	});
});
