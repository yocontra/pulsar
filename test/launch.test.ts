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
	const a = fed.agent(
		home,
		{
			harness: h,
			pid,
			cwd: s.cwd,
			...(sid && { sessionId: sid }),
			...(meta && { meta }),
			...(cfg && { model: cfg.model }),
		},
		{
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
		},
	);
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

describe("launch params, commands & dialogs", () => {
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

	noWin(
		"harnessCommand prefers ACP, passes extension only to native pi/omp, quotes shell ids",
		() =>
			withTempDir("launch-modes-", (bin) => {
				for (const [_id, b, acp] of [
					["claude", "claude", "claude-agent-acp"],
					["codex", "codex", "codex-acp"],
					["opencode", "opencode", "opencode"],
					["pi", "pi", "pi-acp"],
					["antigravity", "agy", "agy"],
				] as const) {
					writeFakeBin(bin, b, `#!/bin/sh\nprintf '%s' '${b}'\n`);
					if (b !== acp) writeFakeBin(bin, acp, "#!/bin/sh\n");
				}
				writeFakeBin(bin, "pulsar", '#!/bin/sh\nprintf \'%s %s\' "$1" "$2"\n');
				const run = (h: LaunchHarness) => runSh(bin, harnessCommand(h)).trim();
				for (const h of [
					"claude",
					"codex",
					"opencode",
					"pi",
					"antigravity",
				] as const)
					expect(run(h)).toBe(`acp ${h}`);
				rmSync(join(bin, "pulsar"));
				expect(run("opencode")).toBe("opencode");
				expect(run("antigravity")).toBe("agy");
				expect(harnessCommand("omp")).toBe("exec omp");
				expect(harnessCommand("antigravity", undefined, true)).toBe("exec agy");
				expect(harnessCommand("copilot")).toBe("exec pulsar acp copilot");

				const ext = "/a path/reader's extension.js";
				for (const c of ["pi", "omp", "pulsar"])
					writeFakeBin(bin, c, "#!/bin/sh\nprintf '%s\\n' \"$@\"\n");
				const cmd = (h: LaunchHarness, r?: string[], nat = false) =>
					runSh(bin, harnessCommand(h, r, nat, ext))
						.trimEnd()
						.split("\n");
				expect(cmd("pi")).toEqual(["acp", "pi"]);
				expect(cmd("pi", undefined, true)).toEqual(["--extension", ext]);
				expect(cmd("omp", ["omp", "--session", "existing"])).toEqual([
					"--session",
					"existing",
					"--extension",
					ext,
				]);
				const id = "space and 'quotes' + $(uname) + `pwd`";
				expect(
					execFileSync(
						"/bin/sh",
						["-c", harnessCommand("cursor", ["/usr/bin/printf", "%s", id])],
						{ encoding: "utf8" },
					),
				).toBe(id);
			}),
	);

	test("piExtensionConfigured, parseLaunchParams & terminalDialog", () =>
		withTempDir("pi-launch-packages-", async (dir) => {
			for (const n of [".pi", "agent", "pulsar-unrelated", "version"])
				mkdirSync(join(dir, n));
			const [projDir, agDir, other, pulsar] = [
				".pi",
				"agent",
				"pulsar-unrelated",
				"version",
			].map((n) => join(dir, n));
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

			const P = (o: Record<string, unknown> = {}) =>
				parseLaunchParams({ ...ok, ...o });
			expect(P()).toEqual(ok as never);
			expect(P({ cwd: "~/x", prompt: "  " })).toEqual({
				...ok,
				cwd: "~/x",
			} as never);
			expect(
				P({ harness: "antigravity", model: "vendor/model", effort: "high" }),
			).toMatchObject({ model: "vendor/model", effort: "high" });
			expect(() => P({ harness: "omp", model: "vendor/model" })).toThrow(
				"require a managed ACP launch",
			);
			expect(() =>
				P({ harness: "antigravity", resumeSessionId: "old", effort: "high" }),
			).toThrow("Cannot resume");
			for (const bad of [
				null,
				[],
				{ ...ok, extra: 1 },
				{ ...ok, nonce: "x" },
				{ ...ok, cwd: "relative/path" },
				{ ...ok, harness: "bash" },
				{ ...ok, harness: "claude --dangerously-skip-permissions" },
				{ ...ok, workspace: "elsewhere" },
				{ ...ok, branch: "x" },
				{ ...ok, workspace: "worktree", branch: "-f" },
				{ ...ok, workspace: "worktree", base: "--upload-pack=x" },
				{ ...ok, prompt: 5 },
			])
				expect(() => parseLaunchParams(bad)).toThrow(/launch:/);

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
		}));
});

tmuxSuite("launching on this node", () => {
	test("archived sessions resume by exact ID across antigravity, pi/omp, codex, opencode & cursor ACP", async () => {
		using scanAgy = spyScan("antigravity");
		const agyId = "66220000-0000-4000-8000-000000000001";
		const dir = join(HOME, ".gemini/antigravity-cli/conversations");
		mkdirSync(dir, { recursive: true });
		const { DatabaseSync: Db } = createRequire(import.meta.url)(
			"node:sqlite",
		) as typeof import("node:sqlite");
		const d1 = new Db(join(dir, `${agyId}.db`));
		d1.exec("CREATE TABLE trajectory_meta(cascade_id TEXT)");
		d1.prepare("INSERT INTO trajectory_meta VALUES (?)").run(agyId);
		d1.close();
		const d2 = new Db(join(dir, "../conversation_summaries.db"));
		d2.exec(
			"CREATE TABLE conversation_summaries(conversation_id TEXT, workspace_uris TEXT, title TEXT, last_modified_time TEXT)",
		);
		d2.prepare(
			"INSERT INTO conversation_summaries VALUES (?, ?, 'Saved', ?)",
		).run(
			agyId,
			JSON.stringify([`file://${project}`]),
			new Date().toISOString(),
		);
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
		const agyParams = lp({ harness: "antigravity", resumeSessionId: agyId });
		await fail(sh({ ...agyParams, cwd: HOME }));
		for (const r of [
			row(agyId, project, "idle"),
			row("pid:123", project),
			row("pid:123", HOME),
			row("pid:123", null),
		]) {
			scanAgy.mockReturnValueOnce(r);
			await fail(sh(agyParams), "conflict");
		}
		scanAgy.mockReturnValueOnce(
			row("pid:123", project, "unknown", { foreignAntigravityStore: "1" }),
		);
		const sAgy = await sh(agyParams);
		await wait(sAgy, "waiting");
		expect(resumedArgs.at(-1)).toEqual(["agy", "--conversation", agyId]);
		const dup = await sh({ ...agyParams, nonce: nonce() });
		await wait(dup, "failed");
		expect(dup.session).toBe(sAgy.session);
		using exactAgy = reg(sAgy, "antigravity", agyId, false, undefined, true);
		expect((await wait(sAgy, "done")).agentId).toBe(exactAgy.agent.id);
		await fail(sh({ ...agyParams, nonce: nonce() }), "conflict");

		for (const h of ["pi", "omp"] as const) {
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
		}

		const codexId = "12450000-0000-4000-8000-000000000999";
		using _cr = spyRead("codex");
		using loaded = spyOn(
			driverFor("codex")!.nativeResume!,
			"loaded",
		).mockResolvedValue("idle");
		const codexParams = lp({ harness: "codex", resumeSessionId: codexId });
		await fail(sh(codexParams), "conflict");
		writeFileSync(join(project, "resume"), "while read line; do :; done\n");
		loaded.mockResolvedValueOnce(null);
		const codexDone = await wait(await sh(codexParams), "done");
		const codexLive = home.service.registry.get(`codex:${codexId}`)!;
		expect(codexDone.agentId).toBe(codexLive.id);
		expect([
			codexLive.registered,
			codexLive.meta.sessionFrom,
			codexLive.meta.tmux,
		]).toEqual([false, "native-resume", undefined]);
		expect(await paneOf(codexLive, { socket: SOCKET })).toBeNull();

		const ocId = "ses_ArchivedTerminal123";
		using _or = spyRead("opencode");
		using _os = spyScan("opencode");
		const ocStart = await sh(
			lp({ harness: "opencode", resumeSessionId: ocId }),
		);
		await wait(ocStart, "waiting");
		const ocExact = seed({
			harness: "opencode",
			sessionId: ocId,
			status: "idle",
			meta: {
				sessionFrom: "tab",
				tuiPid: pane(ocStart.session!, "#{pane_pid}"),
			},
		});
		expect((await wait(ocStart, "done")).agentId).toBe(ocExact.id);
		expect(ocExact.meta.tmux).toBeUndefined();

		const acpId = "space and 'quote/subsession";
		const history = new SessionHistory(home.store, home.name);
		const key = home.service.registry.agentId("cursor", acpId, null);
		const orig = seed({
			harness: "cursor",
			sessionId: acpId,
			branch: null,
			meta: { acp: "1" },
		});
		orig.status = "gone";
		const acpParams = lp({ harness: "cursor", resumeSessionId: acpId });
		history.remember(orig);
		await fail(sh(acpParams));
		orig.meta.acpResume = "1";
		history.remember(orig);
		const sAcp = await sh(acpParams);
		await wait(sAcp, "waiting");
		expect(resumedArgs.at(-1)).toEqual([
			"pulsar",
			"acp",
			"cursor",
			"--resume",
			acpId,
		]);
		using _wrong = reg(sAcp, "cursor", "fresh", true, undefined, true);
		await Bun.sleep(120);
		expect(now(sAcp.id).agentId).toBeNull();
		using _exact = reg(sAcp, "cursor", acpId, true, undefined, true);
		expect((await wait(sAcp, "done")).agentId).toBe(key);
	});

	test("starts in tmux, waits until ready, sends first message, durable receipt, idempotency & auth fallback", async () => {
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
		await until(
			() => existsSync(cwdLog) && !!readFileSync(cwdLog, "utf8").trim(),
			5000,
		);
		expect(readFileSync(cwdLog, "utf8").trim()).toBe(project);
		using r = reg(s, "pi", "team-launch-session");
		const { agent } = r;
		st(agent, "busy");
		await Bun.sleep(250);
		expect([now(s.id).step, sends.length]).toEqual(["waiting", before]);
		st(agent, "idle");
		const done = await wait(s, "done");
		const hs = home.service;
		expect(hs.sharing.get(agent, hs.sharing.homeOperator!).shared).toBe(true);
		expect(done).toMatchObject({ agentId: agent.id, sent: true, error: null });
		expect(sends.at(-1)!.body).toContain("fix the login bug");
		expect(sends.at(-1)!.body).toContain("human operator");
		expect(agent.meta.tmux).toBe(pane(s.session!, "#{pane_id}"));
		expect(agent.name).toBe("login-fixer");
		expect(hs.interest.has(agent.id)).toBe(true);
		expect([
			states.get(s.id)![0]!.step,
			states.get(s.id)!.at(-1)!.step,
		]).toEqual(["starting", "done"]);
		expect(
			home.store.db
				.prepare(
					"SELECT ok, target FROM audit WHERE op = 'agents.launch.result' ORDER BY id DESC LIMIT 1",
				)
				.get(),
		).toEqual({ ok: 1, target: agent.id });

		const pDur = lp({ prompt: "only once" });
		const started = await lh(pDur);
		await wait(started, "waiting");
		const restarted = new Launches({ store: home.store } as LaunchDeps);
		const rec = await restarted.readHere(VERIFIED, {
			op: "launch.receipt",
			nonce: pDur.nonce,
		});
		expect(rec).toMatchObject({
			id: started.id,
			step: "failed",
			uncertain: true,
			session: started.session,
		});
		expect(rec).toEqual(await restarted.start(VERIFIED, pDur));
		expect(() =>
			restarted.start(VERIFIED, { ...pDur, prompt: "other" }),
		).toThrow("different launch");
		expect(sessions(started.session!)).toHaveLength(1);
		kill(started.session);
		await wait(started, "failed");

		const pIdem = lp();
		const [la, lb] = await Promise.all([lh(pIdem), lh(pIdem)]);
		expect(lb.id).toBe(la.id);
		expect((await lh(pIdem)).id).toBe(la.id);
		await wait(la, "waiting");
		expect(sessions(la.session!)).toHaveLength(1);
		kill(la.session);

		mode = "auth";
		const prompt = "keep this draft";
		for (const harness of ["codex", "antigravity"] as const) {
			const sa = await lh(lp({ harness, prompt }));
			expect(await wait(sa, "failed")).toMatchObject({
				nativeFallback: true,
				sent: false,
			});
		}
		expect(sends.some((x) => x.body.includes(prompt))).toBe(false);
		const cop = await wait(
			await lh(lp({ harness: "copilot", prompt })),
			"failed",
		);
		expect(cop.nativeFallback).toBeUndefined();
		expect(cop.error).toContain("needs sign-in");
		mode = "plain";
		const nat = await wait(
			await lh(lp({ harness: "codex", prompt, native: true })),
			"waiting",
		);
		using rn = reg(nat, "codex");
		st(rn.agent, "idle");
		await wait(nat, "done");
		expect(sends.filter((x) => x.body.includes(prompt))).toHaveLength(1);
	});

	test("trust dialog, worktree/symlink, and failure paths (exit, timeout, pull-only, missing cwd)", async () => {
		mode = "trust";
		const before = sends.length;
		const stTrust = await lh(lp({ prompt: "hello" }));
		expect((await wait(stTrust, "terminal")).detail).toBe(
			"Waiting in the terminal: folder trust",
		);
		using rt = reg(stTrust);
		st(rt.agent, "idle");
		await Bun.sleep(250);
		expect([now(stTrust.id).step, sends.length]).toEqual(["terminal", before]);
		tmux("send-keys", "-t", `=${stTrust.session}:`, "-l", "y");
		tmux("send-keys", "-t", `=${stTrust.session}:`, "Enter");
		await wait(stTrust, "done");
		expect(sends.at(-1)?.body).toContain("hello");
		expect(readFileSync(logs.at(-1)!, "utf8")).toContain("trusted:y");

		mode = "plain";
		const repo = join(HOME, "repo"),
			sub = join(repo, "sub");
		initRepo(repo, "base-branch");
		const refs = (await hr({ op: "launch.refs", cwd: sub })) as LaunchRefs;
		expect([
			refs.root,
			refs.current,
			refs.branches.map((b) => b.name).sort(),
		]).toEqual([repo, "main", ["base-branch", "main"]]);
		const wt = await lh(
			lp({
				cwd: sub,
				workspace: "worktree",
				branch: "feat/x",
				base: "base-branch",
			}),
		);
		const wtPath = join(HOME, "repo-feat-x");
		expect([wt.step, wt.cwd, wt.branch]).toEqual([
			"worktree",
			join(wtPath, "sub"),
			"feat/x",
		]);
		const waiting = await wait(wt, "waiting", 8000);
		expect(existsSync(join(wtPath, "sub", "a.txt"))).toBe(true);
		expect(git(wtPath, "rev-parse", "--abbrev-ref", "HEAD")).toBe("feat/x");
		{
			using _r = reg(waiting);
			await wait(wt, "done");
		}
		for (const o of [
			{ branch: "feat/x" },
			{ branch: "bad..name" },
			{ base: "no-such-branch" },
			{ cwd: project },
		])
			await fail(lh(lp({ cwd: repo, workspace: "worktree", ...o })));

		const repo2 = join(HOME, "repo2"),
			link = join(root, "linked-repo");
		initRepo(repo2);
		symlinkSync(repo2, link);
		const wtLink = await lh(
			lp({ cwd: join(link, "sub"), workspace: "worktree", branch: "via-link" }),
		);
		expect(wtLink.cwd).toBe(join(HOME, "repo2-via-link", "sub"));
		await wait(wtLink, "waiting", 8000);
		kill(wtLink.session);

		mode = "exit";
		expect(await wait(await lh(lp({ prompt: "x" })), "failed")).toMatchObject({
			error: expect.stringMatching(/^pi exited/),
			sent: false,
		});

		mode = "plain";
		const bPull = sends.length;
		const sPull = await lh(lp({ prompt: "x" }));
		await wait(sPull, "waiting");
		const pid = Number(pane(sPull.session!, "#{pane_pid}"));
		const pullAg = seed({
			sessionId: `scan-${pid}`,
			pid,
			project: "proj",
			branch: null,
			status: "idle",
		});
		expect(pullAg.reach).toBe("pull");
		expect((await wait(sPull, "failed", 8000)).error).toContain(
			"can't reach its session",
		);
		expect(sends.length).toBe(bPull);
		home.service.registry.markGone(pullAg);
		kill(sPull.session);

		const sTo = await lh(lp({ prompt: "x" }));
		expect((await wait(sTo, "failed", 8000)).error).toContain(
			"didn't connect to Pulsar",
		);
		kill(sTo.session);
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
	const probeTest = (
		name: string,
		timing: Record<string, number>,
		fn: (l: Launches, f: ReturnType<typeof fakeShell>) => Promise<void>,
	) =>
		noWin(name, () =>
			withTempDir("probe-", (dir) => {
				const f = fakeShell(dir);
				return fn(
					new Launches({
						registry: { all: () => [], pool: null },
						machineId: () => "m1",
						machine: () => "m1",
						shell: f.sh,
						timing,
					} as unknown as LaunchDeps),
					f,
				);
			}),
		);

	probeTest(
		"escapes/noise ignored & concurrent reads share shell",
		{},
		async (l, f) => {
			for (const o of await Promise.all([
				l.options(),
				l.options(),
				l.options(),
			]))
				expect([o.checked, installed(o)]).toEqual([true, bins]);
			expect(f.runs()).toBe(1);
			const o = await l.options();
			expect([hasH(o, "claude")?.mode, hasH(o, "codex")?.mode]).toEqual([
				"native",
				"acp",
			]);
		},
	);

	test("parseProbe extracts marked lines regardless of ANSI", () => {
		expect([
			...parseProbe(
				"\x1b]1337;RemoteHost=a@b\x07\x1b]1337;CurrentDir=/x\x1b\\PULSAR_BIN:claude:/u/bin/claude\n\x1b[1mPULSAR_BIN:pi:/u/bin/pi\x1b[0m\nPULSAR_BIN:omp:alias omp=x\n/u/bin/codex\n",
			),
		]).toEqual(["claude", "pi"]);
	});

	probeTest(
		"timeout is not cached; next read probes again",
		{ probeMs: 1000, probeWaitMs: 2000 },
		async (l, f) => {
			writeFileSync(f.slow, "timeout");
			expect((await l.options()).checked).toBe(false);
			writeFileSync(f.slow, "");
			expect((await l.options()).checked).toBe(true);
			expect(f.runs()).toBe(2);
			await l.options();
			expect(f.runs()).toBe(2);
		},
	);
});

test("relay expiry, machine name resolution, ACLs & options", async () => {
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
		expect([launches.get(active.id), launches.get(fresh.id)]).toEqual([
			null,
			fresh,
		]);
	} finally {
		launches.stopFollowing();
		reply.mockRestore();
	}

	for (const m of [
		home.service.machineId,
		"home",
		"HOME",
		"home.tail-fake.ts.net",
	]) {
		expect(
			((await hr({ op: "launch.options" }, m)) as LaunchOptions).machineId,
		).toBe(home.service.machineId);
		expect(
			((await hr({ op: "launch.refs", cwd: project }, m)) as LaunchRefs).root,
		).toBeNull();
	}
	await fail(hr({ op: "launch.options" }, "elsewhere"), "not_found");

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

	if (process.platform !== "win32") {
		const cwd = join(HOME, "options-project");
		mkdirSync(cwd);
		seed({ sessionId: "options-project", cwd });
		const o = (await hr({ op: "launch.options" })) as LaunchOptions;
		expect([o.machine, o.home, o.projects.some((x) => x.path === cwd)]).toEqual(
			["home", HOME, true],
		);
		expect(o.harnesses.map((h) => h.id)).toEqual(
			Object.keys(LAUNCH_HARNESSES) as LaunchHarness[],
		);
		expect([
			hasH(o, "codex")?.installed,
			hasH(o, "antigravity")?.installed,
		]).toEqual([true, true]);
	}
	if (!HAS_TMUX) return;
	mode = "plain";
	const s = await lh(lp(), "HOME");
	expect([s.machineId, s.id.includes("/")]).toEqual([
		home.service.machineId,
		false,
	]);
	await wait(s, "waiting");
	kill(s.session);
});

tmuxSuite("launching on another machine & over HTTP", () => {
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

	test("relay verifies, follows across partition, honors configured settings & rejects malformed", async () => {
		mode = "plain";
		const params = lp({ prompt: "remote hello" });
		const s = await remote(params, await sign(params));
		const { hid, localId } = splitId(s);
		using r = reg(await wait(localId, "waiting"));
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
			expect(sends.at(-1)!.body).toContain("remote hello");
			expect([
				!!relay.service.registry.find(`${hid}/${agent.id}`),
				relay.service.interest.has(`${hid}/${agent.id}`),
				home.service.interest.has(agent.id),
				states.get(s.id)!.at(-1)!.step,
			]).toEqual([true, true, true, "done"]);
			expect(
				((await rRead({ op: "launch.options" })) as LaunchOptions).machine,
			).toBe("home");
			expect(
				await rRead({ op: "launch.receipt", nonce: params.nonce }),
			).toMatchObject({
				id: s.id,
				step: "done",
				sent: true,
			});
		} finally {
			tailnet.heal("relay", "home");
		}

		const prompt = "settings on first remote prompt";
		const cfgParams = lp({
			harness: "antigravity",
			model: "fixture-plan",
			effort: "high",
			prompt,
		});
		expect(
			await code(
				remote({ ...cfgParams, model: "modified" }, await sign(cfgParams)),
			),
		).not.toBe("ok");
		const sc = await remote(cfgParams, await sign(cfgParams));
		const cfgSplit = splitId(sc);
		const target = await wait(cfgSplit.localId, "waiting");
		expect(resumedArgs.at(-1)).toEqual([
			"pulsar",
			"acp",
			"antigravity",
			"--model",
			"fixture-plan",
			"--effort",
			"high",
		]);
		using rc = reg(target, "antigravity", "fixture-settings", true, {
			model: "fixture-base",
			effort: "high",
		});
		st(rc.agent, "idle");
		await until(() => now(cfgSplit.localId).agentId === rc.agent.id, 5000);
		expect(sends.some((x) => x.agentId === rc.agent.id)).toBe(false);
		rc.agent.model = "fixture-plan";
		expect(await wait(sc.id, "done", 8000, relay)).toMatchObject({
			agentId: `${cfgSplit.hid}/${rc.agent.id}`,
			sent: true,
		});
		expect(
			sends.filter((x) => x.agentId === rc.agent.id).map((x) => x.body),
		).toEqual([expect.stringContaining(prompt)]);

		for (const bad of [
			lp({ cwd: "relative" }),
			lp({ harness: "pi; rm -rf /" }),
		])
			await fail(remote(bad, await sign(bad)));
		await fail(remote(lp()), "session_required");
	});

	test("HTTP routes, passkey session gate & launch stream events", async () => {
		const http = new HttpTransport(home.service, {
			identity: new StaticIdentity(OWNER, "phone"),
			owner: OWNER,
			hosts: ["127.0.0.1"],
			port: 0,
			webRoot: null,
			hub: { coalesceMs: 30 },
		});
		await http.listen();
		const base = `http://127.0.0.1:${http.port}`,
			origin = `http://localhost:${http.port}`;
		const key = await enrollPasskey(base, { origin, label: "Mac" });
		try {
			mode = "plain";
			// biome-ignore lint/suspicious/noExplicitAny: test JSON responses
			const g = (p: string) => json<any>(base, p);
			const pL = (b: unknown, t?: string) =>
				t
					? postAs(base, "/agents/launch", b, t)
					: post(base, "/agents/launch", b);
			expect((await g("/hello")).body.features).toContain("launch");
			const mid = home.service.machineId;
			expect(
				(
					await g(
						`/machines/home/refs?cwd=${encodeURIComponent(join(HOME, "repo"))}`,
					)
				).body.current,
			).toBe("main");
			expect((await g("/machines/nowhere/projects")).status).toBe(404);
			for (const m of [mid, "home", "HOME", "home.tail-fake.ts.net", "local"]) {
				const r = await g(`/machines/${m}/projects`);
				expect(r.body).toMatchObject({ machineId: mid, checked: true });
				expect(hasH(r.body, "codex")?.installed).toBe(true);
			}

			const sse = await openSse(base, { headers: { Origin: origin } });
			try {
				const params = lp();
				const ref = await pL({ params });
				expect([ref.status, (ref.body.error as { code: string }).code]).toEqual(
					[401, "session_required"],
				);
				const { token } = await startSession(base, {
					origin,
					label: "Mac",
					key,
				});
				expect(
					(await pL({ params: { ...params, harness: "sh" } }, token)).status,
				).toBe(400);
				const r = await pL({ params }, token);
				expect(r.status).toBe(200);
				await until(
					() =>
						sse.events.some(
							(e) => e.event === "launch" && e.data.id === r.body.id,
						),
					5000,
				);
				expect((await g(`/launches/${r.body.id}`)).body.id).toBe(r.body.id);
				expect(
					(await g(`/launches/receipt?nonce=${params.nonce}`)).body.launch?.id,
				).toBe(r.body.id);
				expect(
					(await g("/launches/receipt?nonce=missing-request")).body.launch,
				).toBeNull();
				expect((await g("/launches/nope")).status).toBe(404);
				await wait(r.body.id as string, "waiting");
				kill(r.body.session as string);
			} finally {
				await sse.close();
			}
		} finally {
			await http.close();
		}
	});
});
