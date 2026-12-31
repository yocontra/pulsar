import { afterEach, describe, expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import {
	mkdirSync,
	mkdtempSync,
	readFileSync,
	realpathSync,
	rmSync,
	statSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { basename, join } from "node:path";
import { PassThrough } from "node:stream";
import { runPluginConformance } from "../src/conformance.ts";
import {
	CLI_COMMAND,
	DOCTOR_CHECK,
	type DoctorCheckContribution,
	type ExtensionPoint,
	HTTP_ROUTE,
	type HttpRouteContribution,
	type PluginContext,
	type PluginId,
	POOL,
	RPC,
	type RpcContribution,
	WEB_EXTENSION,
	type WebExtensionContribution,
} from "../src/plugin-sdk.ts";
import { parseSshAddArgs, runSshCli } from "../src/plugins/builtin/ssh/cli.ts";
import {
	assertNoSecretFields,
	buildSshArgs,
	buildSshKeyscanArgs,
	ensureControlDir,
	parseHostKeyFingerprint,
	probeSshHost,
	type SshExecRequest,
	type SshExecResult,
	type SshHostConfig,
	type SshRunner,
	shellQuotePosix,
	spawnSshRunner,
	validateSshHostInput,
} from "../src/plugins/builtin/ssh/control-master.ts";
import {
	createSshPlugin,
	sshPlugin,
} from "../src/plugins/builtin/ssh/daemon.ts";
import { SshPoolProvider } from "../src/plugins/builtin/ssh/pool.ts";
import {
	gitDiff,
	gitStatus,
	launchRemoteSession,
	listRemoteFiles,
	listRemoteSessions,
	openRemoteTerminal,
	readRemoteFile,
	resolveRemoteUnderRoot,
	searchRemoteFiles,
} from "../src/plugins/builtin/ssh/remote-ops.ts";
import { CompositePool, type PoolView } from "../src/service/pool.ts";
import type { Agent } from "../src/types.ts";

const tempDirs: string[] = [];
function makeTmpDir(): string {
	const dir = mkdtempSync(join(tmpdir(), "pulsar-ssh-test-"));
	tempDirs.push(dir);
	return dir;
}

afterEach(() => {
	for (const d of tempDirs.splice(0)) {
		rmSync(d, { recursive: true, force: true });
	}
});

const SAMPLE_ED25519_PUB_LINE =
	"example.com ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIOMqqnkVzrm0SdG6UOoqKLsabgH5C9okWi0dh2l9GKJl";

/** What the remote status script prints. */
const statusOutput = (header: string, ...entries: string[]) =>
	["/srv/app", "", "", "", "", `## ${header}`, ...entries, ""]
		.map((x) => `${x}\0`)
		.join("");

function makeMockRunner(
	handler: (req: SshExecRequest) => SshExecResult | Promise<SshExecResult>,
): SshRunner & { calls: SshExecRequest[]; streamCalls: string[][] } {
	const calls: SshExecRequest[] = [];
	const streamCalls: string[][] = [];
	return {
		calls,
		streamCalls,
		which: async (bin) => (bin === "ssh" ? "/usr/bin/ssh" : null),
		exec: async (req) => {
			calls.push(req);
			return handler(req);
		},
		openStream: (req) => {
			streamCalls.push([...req.args]);
			const stdin = new PassThrough();
			const stdout = new PassThrough();
			const stderr = new PassThrough();
			const exited = Promise.resolve(0);
			return {
				stdin,
				stdout,
				stderr,
				exited,
				close: () => {
					stdin.end();
					stdout.end();
					stderr.end();
				},
			};
		},
	};
}

function makeHarnessContext(initialStorage: Record<string, unknown> = {}) {
	const storage = new Map<string, string>();
	for (const [k, v] of Object.entries(initialStorage)) {
		storage.set(k, JSON.stringify(v));
	}
	const contribs = new Map<string, unknown[]>();
	const jobs: string[] = [];
	const keepAlives: string[] = [];

	const add = <T>(point: ExtensionPoint<T>, value: T) => {
		const list = contribs.get(point.id) ?? [];
		list.push(value);
		contribs.set(point.id, list);
		return () => {
			const cur = contribs.get(point.id);
			if (!cur) return;
			const idx = cur.indexOf(value);
			if (idx >= 0) cur.splice(idx, 1);
		};
	};

	const ctx: PluginContext = {
		id: "ssh" as PluginId,
		config: Object.freeze({}),
		machine: "local-test",
		machineId: "m_local",
		version: "0.0.0-test",
		log: () => {},
		contribute: add,
		observe: () => () => {},
		service: () => () => {},
		use: () => () => {},
		pulsar: {
			on: () => () => {},
			onAny: () => () => {},
			emit: () => {},
			send: async () => ({ message: {}, receipts: [] }),
			reply: async () => ({ message: {}, receipts: [] }),
			postRoom: async () => ({}),
			agents: {
				list: () => [],
				get: () => undefined,
				stop: async () => ({}),
				spawn: async () => ({}),
			},
		},
		storage: {
			dir: async () => "/tmp/ssh-test-storage",
			readJson: async (key, fallback) => {
				const raw = storage.get(key);
				return raw === undefined ? fallback : JSON.parse(raw);
			},
			writeJson: async (key, value) => {
				storage.set(key, JSON.stringify(value));
			},
			readText: async (key) => storage.get(key) ?? null,
			writeText: async (key, value) => {
				storage.set(key, value);
			},
			delete: async (key) => storage.delete(key),
		},
		jobs: {
			every: (name) => {
				jobs.push(name);
				return () => {};
			},
		},
		keepAlive: (reason) => {
			keepAlives.push(reason);
			return () => {};
		},
		http: {
			route: () => () => {},
			get: () => () => {},
			post: () => () => {},
			put: () => () => {},
			delete: () => () => {},
			fetch: (handler, opts) => add(HTTP_ROUTE, { fetch: handler, ...opts }),
			ui: () => () => {},
			emit: () => {},
		},
		rpc: {
			handle: (method, handler, opts) =>
				add(RPC, { method, handler, access: opts?.access }),
		},
	};

	const getAll = <T>(point: ExtensionPoint<T>) =>
		(contribs.get(point.id) ?? []) as T[];

	return { ctx, getAll, jobs, keepAlives, storage };
}

function makeFakeMeshPool(): PoolView {
	const meshAgent: Agent = {
		id: "mesh1/a1",
		name: "Mesh Agent",
		harness: "claude",
		sessionId: "a1",
		pid: null,
		cwd: "/repo",
		project: "demo",
		branch: "main",
		machine: "desktop",
		tags: [],
		status: "idle",
		model: null,
		activity: null,
		inbound: "accept",
		registered: true,
		reach: "pull",
		lastSeen: 1,
		createdAt: 1,
		meta: {},
	};
	return {
		machineId: "mesh1",
		agents: () => [meshAgent],
		get: (addr) => (addr === "mesh1/a1" ? meshAgent : undefined),
		needsYou: () => null,
		wake: () => null,
		hasTranscript: () => false,
		statusSince: () => null,
		canStop: () => false,
		stopOptions: async () => ({}),
		stopAgent: async () => ({}),
		machines: () => [
			{ machineId: "mesh1", name: "desktop", link: "tailnet", agents: 1 },
		],
		machine: (mid) =>
			mid === "mesh1"
				? { machineId: "mesh1", name: "desktop", link: "tailnet", agents: 1 }
				: undefined,
		version: () => 1,
		enqueue: () => ({ state: "queued", detail: "mesh", via: "pool" }),
		ask: async () => ({ answers: [], missing: [] }),
		sender: () => null,
		actingOptions: async () => ({}),
		acting: async () => ({}),
		machineIdOf: (n) => (n === "desktop" ? "mesh1" : null),
		transcripts: {
			page: async () => ({
				available: false,
				missing: "unsupported",
				events: [],
				cursor: null,
			}),
			image: async () => ({ mediaType: "image/png", data: Buffer.alloc(0) }),
			subscribe: () => () => {},
		},
		approvals: {
			approval: () => null,
			pendingFor: () => [],
			options: async () => ({ options: {} }),
			decide: async () => ({}) as never,
		},
		attachments: {
			progress: async () => ({}) as never,
			chunk: async () => ({}) as never,
			files: async (addr) => ({
				agent: addr,
				available: true,
				items: [{ path: "mesh-file.ts", kind: "file" }],
			}),
			tree: async (addr, p) => ({
				agent: addr,
				path: p,
				available: true,
				entries: [{ name: "mesh.txt", path: "mesh.txt", kind: "file" }],
			}),
			read: async (addr, p) => ({
				agent: addr,
				path: p,
				available: true,
				kind: "text",
				text: "from-mesh",
			}),
			image: async () => ({ mediaType: "image/png", data: Buffer.alloc(0) }),
		},
	};
}

describe("ssh plugin conformance & dormancy", () => {
	test("passes runPluginConformance", async () => {
		const res = await runPluginConformance(sshPlugin);
		expect(res.ok).toBe(true);
		expect(res.issues).toEqual([]);
	});

	test("stays dormant when hosts.json has zero hosts", async () => {
		const tmp = makeTmpDir();
		const cmDir = join(tmp, "should-not-exist");
		const runner = makeMockRunner(() => ({ code: 0, stdout: "", stderr: "" }));
		const plugin = createSshPlugin({ runner, controlDir: cmDir });
		const harness = makeHarnessContext();

		const cleanup = await plugin.daemon!(harness.ctx);
		expect(harness.getAll(POOL)).toHaveLength(0);
		expect(runner.calls).toHaveLength(0);
		expect(harness.jobs).toHaveLength(0);
		expect(harness.keepAlives).toHaveLength(0);
		expect(() => statSync(cmDir)).toThrow();

		// Doctor check reports binary OK and dormant note without probing.
		const docs = harness.getAll<DoctorCheckContribution>(DOCTOR_CHECK);
		expect(docs).toHaveLength(1);
		const docRes = await docs[0]!.run();
		expect(docRes.some((r) => r.status === "ok")).toBe(true);
		expect(docRes.some((r) => r.status === "note")).toBe(true);
		expect(runner.calls).toHaveLength(0);

		// Web extension registers extension.js which exists on disk.
		const webExts = harness.getAll<WebExtensionContribution>(WEB_EXTENSION);
		expect(webExts).toHaveLength(1);
		expect(webExts[0]!.scripts?.[0]?.entry).toBe("extension.js");
		const extJs = readFileSync(
			join(webExts[0]!.assetsDir!, "extension.js"),
			"utf8",
		);
		expect(extJs).toContain("SSH Hosts");
		expect(extJs).toContain("/api/plugins/ssh");

		await cleanup?.();
	});
});

describe("ssh validation & security", () => {
	test("rejects forbidden secret fields", () => {
		for (const field of [
			"password",
			"passphrase",
			"privateKey",
			"keyContent",
			"private_key",
			"key_content",
		]) {
			expect(() =>
				validateSshHostInput({
					id: "box1",
					target: "alice@example.com",
					[field]: "supersecret",
				}),
			).toThrow(/forbidden field/i);
		}
		expect(() => assertNoSecretFields({ nested: { password: "x" } })).toThrow(
			/forbidden field/i,
		);
	});

	test("rejects flag injection, shell metacharacters, bad ports, and null bytes", () => {
		const badTargets = [
			"-oProxyCommand=id",
			"alice@-oProxyCommand=id",
			"-lroot",
			"example.com;id",
			"$(whoami)",
			"`id`",
			"host name",
			"a@b@c",
			"example.com\nid",
			"alice;rm@example.com",
		];
		for (const target of badTargets) {
			expect(() => validateSshHostInput({ id: "box", target })).toThrow();
		}

		for (const port of [0, -1, 65536, 22.5, "22;id", "abc", Number.NaN]) {
			expect(() =>
				validateSshHostInput({
					id: "box",
					target: "alice@example.com",
					port,
				}),
			).toThrow();
		}

		expect(() =>
			validateSshHostInput({
				id: "-bad",
				target: "example.com",
			}),
		).toThrow();
		expect(() =>
			validateSshHostInput({
				id: "box",
				target: "example.com",
				identityFile: "-oProxyCommand=id",
			}),
		).toThrow();
		expect(() =>
			validateSshHostInput({
				id: "box",
				target: "example.com",
				defaultCwd: "/srv\0/app",
			}),
		).toThrow();
		expect(() => shellQuotePosix("hello\0world")).toThrow();
		expect(shellQuotePosix("it's a test; $(id)")).toBe(
			"'it'\\''s a test; $(id)'",
		);
	});

	test("builds hardened ControlMaster argv and private 0700 control dir", async () => {
		const tmp = makeTmpDir();
		const cmDir = await ensureControlDir(join(tmp, "cm"));
		if (process.platform !== "win32")
			expect(statSync(cmDir).mode & 0o777).toBe(0o700);

		const host = validateSshHostInput({
			id: "prod",
			target: "deploy@build.example.com",
			port: 2222,
			identityFile: "~/.ssh/id_ed25519",
		});
		const args = buildSshArgs(host, "echo hi", { controlDir: cmDir });
		expect(args).toContain("ControlMaster=auto");
		expect(args).toContain("ControlPersist=300");
		expect(args).toContain("BatchMode=yes");
		expect(args).toContain("ConnectTimeout=10");
		expect(args).toContain(`ControlPath=${join(cmDir, "%C")}`);
		expect(args).toContain("-p");
		expect(args).toContain("2222");
		expect(args).toContain("-i");
		expect(args).toContain("~/.ssh/id_ed25519");
		expect(args).toContain("-l");
		expect(args).toContain("deploy");
		const sepIdx = args.indexOf("--");
		expect(args[sepIdx + 1]).toBe("build.example.com");
		expect(args[sepIdx + 2]).toBe("echo hi");

		const scanArgs = buildSshKeyscanArgs(host);
		expect(scanArgs.slice(-2)).toEqual(["--", "build.example.com"]);
		expect(scanArgs).toContain("2222");
	});

	test("parses host key fingerprints and prevents path traversal", () => {
		const fp = parseHostKeyFingerprint(SAMPLE_ED25519_PUB_LINE);
		expect(fp?.keyType).toBe("ssh-ed25519");
		expect(fp?.fingerprint.startsWith("SHA256:")).toBe(true);

		const keygenFp = parseHostKeyFingerprint(
			"256 SHA256:uNiVztksCsDhcc0u9e8BujQXVUpKZIDTMczCvj3tD2s example.com (ED25519)",
		);
		expect(keygenFp).toEqual({
			keyType: "ed25519",
			fingerprint: "SHA256:uNiVztksCsDhcc0u9e8BujQXVUpKZIDTMczCvj3tD2s",
		});

		expect(resolveRemoteUnderRoot("/srv/app", "src/index.ts")).toBe(
			"/srv/app/src/index.ts",
		);
		expect(() =>
			resolveRemoteUnderRoot("/srv/app", "../../etc/passwd"),
		).toThrow(/escapes root/);
	});
});

describe("remote-ops & CompositePool routing", () => {
	const host: SshHostConfig = {
		id: "devbox",
		host: "dev.example.com",
		user: "alice",
		defaultCwd: "/srv/app",
		addedAt: 1000,
	};

	test("remote ops execute safe SSH commands and parse outputs", async () => {
		const runner = makeMockRunner((req) => {
			if (req.bin === "ssh-keyscan") {
				return { code: 0, stdout: `${SAMPLE_ED25519_PUB_LINE}\n`, stderr: "" };
			}
			const cmd = req.args.at(-1) ?? "";
			if (cmd.includes("__PULSAR_SSH_OK__")) {
				return {
					code: 0,
					stdout: "__PULSAR_SSH_OK__\nLinux 6.8.0 x86_64\n",
					stderr: "",
				};
			}
			if (cmd.includes("list-sessions")) {
				return {
					code: 0,
					stdout: "$1\twork\t2\t1\t1700000000\t/srv/app\n",
					stderr: "",
				};
			}
			if (cmd.includes("tmux new-session")) {
				return { code: 0, stdout: "", stderr: "" };
			}
			if (cmd.includes("printf 'd\\t%s\\n'")) {
				return { code: 0, stdout: "d\tsrc\nf\tREADME.md\n", stderr: "" };
			}
			if (cmd.includes("head -c")) {
				return { code: 0, stdout: "hello remote\n", stderr: "" };
			}
			if (cmd.includes("git ls-files")) {
				return { code: 0, stdout: "src/app.ts\nsrc/util.ts\n", stderr: "" };
			}
			if (cmd.includes("status --porcelain=v1 -b")) {
				return {
					code: 0,
					stdout: statusOutput(
						"main...origin/main [ahead 1]",
						" M src/app.ts",
						"?? notes.md",
					),
					stderr: "",
				};
			}
			if (cmd.includes(" diff ")) {
				return { code: 0, stdout: "@@ -1 +1 @@\n-old\n+new\n", stderr: "" };
			}
			return { code: 0, stdout: "", stderr: "" };
		});

		const probe = await probeSshHost(runner, host);
		expect(probe.ok).toBe(true);
		expect(probe.remoteUname).toBe("Linux 6.8.0 x86_64");
		expect(probe.hostKeyFingerprint?.startsWith("SHA256:")).toBe(true);

		const sessions = await listRemoteSessions(runner, host);
		expect(sessions).toHaveLength(1);
		expect(sessions[0]!.name).toBe("work");
		expect(sessions[0]!.attached).toBe(true);

		const launched = await launchRemoteSession(runner, host, {
			sessionName: "agent-1",
			cwd: "/srv/app",
			command: "bash -l",
		});
		expect(launched.ok).toBe(true);
		expect(() =>
			launchRemoteSession(runner, host, { sessionName: "bad;id" }),
		).toThrow();

		const tree = await listRemoteFiles(runner, host, "/srv/app", "");
		expect(tree.available).toBe(true);
		expect(tree.entries.map((e) => `${e.kind}:${e.name}`)).toEqual([
			"dir:src",
			"file:README.md",
		]);

		const content = await readRemoteFile(runner, host, "/srv/app", "README.md");
		expect(content.available).toBe(true);
		expect(content.kind).toBe("text");
		expect(content.text).toBe("hello remote\n");

		const search = await searchRemoteFiles(runner, host, "/srv/app", "app");
		expect(search.available).toBe(true);
		expect(search.items.map((i) => i.path)).toEqual([
			"src/app.ts",
			"src/util.ts",
		]);

		const status = await gitStatus(runner, host, "/srv/app");
		expect(status.available).toBe(true);
		expect(status.branch).toBe("main");
		expect(status.upstream?.ahead).toBe(1);
		expect(status.files.map((f) => `${f.status}:${f.path}`)).toEqual([
			"modified:src/app.ts",
			"untracked:notes.md",
		]);

		const diff = await gitDiff(
			runner,
			host,
			"/srv/app",
			"worktree",
			"src/app.ts",
		);
		expect(diff.patch).toContain("+new");

		const term = openRemoteTerminal(runner, host, { cwd: "/srv/app" });
		expect(runner.streamCalls[0]).toContain("-tt");
		term.close();
		expect(await term.exited).toBe(0);
	});

	const lister = () =>
		makeMockRunner(() => ({ code: 0, stdout: "f\ta.ts\n", stderr: "" }));

	test("files below the login folder keep the full folder name", async () => {
		const tree = await listRemoteFiles(lister(), host, ".", "src");
		expect(tree.entries.map((e) => e.path)).toEqual(["src/a.ts"]);
	});

	test("a root with a slash at the end opens its subfolders and still blocks escapes", async () => {
		const root = "/home/u/";
		expect(resolveRemoteUnderRoot(root, "src")).toBe("/home/u/src");
		expect(resolveRemoteUnderRoot(root, "/home/u/src")).toBe("/home/u/src");
		expect(resolveRemoteUnderRoot("/", "/etc")).toBe("/etc");
		for (const bad of ["../other", "/home/user2", "/etc"])
			expect(() => resolveRemoteUnderRoot(root, bad)).toThrow("escapes root");
		const tree = await listRemoteFiles(lister(), host, root, "src");
		expect(tree.entries.map((e) => e.path)).toEqual(["src/a.ts"]);
	});

	test("git status names the branch of a repo with no commits", async () => {
		for (const [header, branch, upstream] of [
			["No commits yet on main", "main", null],
			["No commits yet on dev...origin/dev", "dev", { ref: "origin/dev" }],
			["Initial commit on main", "main", null],
			["No", "No", null],
		] as const) {
			const runner = makeMockRunner(() => ({
				code: 0,
				stdout: statusOutput(header),
				stderr: "",
			}));
			expect(await gitStatus(runner, host, "/srv/app")).toMatchObject({
				branch,
				upstream,
			});
		}
	});

	/** Runs the remote command on this machine, as sshd would. */
	const localShell = () =>
		makeMockRunner((req) => {
			const r = spawnSync("sh", ["-c", req.args.at(-1)!], {
				encoding: "utf8",
			});
			return { code: r.status ?? 1, stdout: r.stdout, stderr: r.stderr };
		});

	const remoteRepo = () => {
		const root = realpathSync(mkdtempSync(join(tmpdir(), "pulsar-ssh-git-")));
		tempDirs.push(root);
		const git = (...args: string[]) => {
			const r = spawnSync("git", args, { cwd: root, encoding: "utf8" });
			if (r.status) throw new Error(r.stderr);
			return r.stdout.trim();
		};
		git("init", "-q", "-b", "main");
		git("config", "user.email", "t@example.com");
		git("config", "user.name", "t");
		git("config", "commit.gpgsign", "false");
		mkdirSync(join(root, "sub"));
		const write = (name: string, text: string) =>
			writeFileSync(join(root, name), text);
		return { root, git, write };
	};

	// The remote machine has a POSIX shell and POSIX paths.
	const posixTest = test.skipIf(process.platform === "win32");

	posixTest(
		"changes in a subfolder, with special names, or already staged have a diff",
		async () => {
			const { root, git, write } = remoteRepo();
			const runner = localShell();
			const cwd = join(root, "sub");
			const patch = async (file: string) =>
				(await gitDiff(runner, host, cwd, "worktree", file)).patch;

			write("sub/first.txt", "first\n");
			git("add", ".");
			expect(await patch("sub/first.txt")).toContain("+first");

			write("sub/a b.txt", "1\n");
			write("sub/é.txt", "1\n");
			const old = "old -> name.txt";
			write(old, "a long line so that git sees the rename\n");
			git("add", ".");
			git("commit", "-qm", "one");
			write("sub/a b.txt", "two\n");
			write("sub/é.txt", "three\n");
			git("add", "sub/é.txt");
			git("mv", old, "sub/new.txt");
			write("sub/untracked.txt", "four\n");

			const status = await gitStatus(runner, host, cwd);
			expect(status).toMatchObject({
				available: true,
				root,
				repo: basename(root),
				branch: "main",
				head: git("rev-parse", "HEAD"),
			});
			expect(
				status.files
					.map((f) => [f.path, f.oldPath, f.status, f.staged, f.unstaged])
					.sort(),
			).toEqual(
				[
					["sub/a b.txt", undefined, "modified", false, true],
					["sub/new.txt", old, "renamed", true, false],
					["sub/untracked.txt", undefined, "untracked", false, true],
					["sub/é.txt", undefined, "modified", true, false],
				].sort(),
			);
			expect(await patch("sub/a b.txt")).toContain("+two");
			expect(await patch("sub/é.txt")).toContain("+three");
			expect(await patch("sub/untracked.txt")).toContain("+four");
			expect((await patch("/etc/hosts")) || "").toBe("");

			git("checkout", "-q", "--detach");
			expect(await gitStatus(runner, host, cwd)).toMatchObject({
				branch: null,
				head: git("rev-parse", "HEAD"),
			});
		},
	);

	test("branch changes compare with the base branch", async () => {
		const { root, git, write } = remoteRepo();
		const runner = localShell();
		write("a.txt", "a\n");
		git("add", ".");
		git("commit", "-qm", "one");
		const fork = git("rev-parse", "HEAD");
		git("switch", "-q", "-c", "feat");
		write("a.txt", "branch\n");
		write("b.txt", "b\n");
		git("add", ".");
		git("commit", "-qm", "two");
		write("c.txt", "c\n");

		const status = await gitStatus(runner, host, root, { mode: "base" });
		expect(status).toMatchObject({
			available: true,
			branch: "feat",
			base: { ref: "main", ahead: 1, behind: 0, mergeBase: fork },
			total: 3,
		});
		expect(status.files.map((f) => [f.path, f.status])).toEqual([
			["a.txt", "modified"],
			["b.txt", "added"],
			["c.txt", "untracked"],
		]);
		expect(
			(await gitDiff(runner, host, root, "base", "a.txt")).patch,
		).toContain("+branch");

		git("branch", "-m", "main", "trunk");
		expect(await gitStatus(runner, host, root, { mode: "base" })).toMatchObject(
			{
				available: false,
				reason: "no_base",
				branch: "feat",
				files: [],
			},
		);
	});

	test("file search outside a repo lists only files", async () => {
		const root = realpathSync(mkdtempSync(join(tmpdir(), "pulsar-ssh-find-")));
		tempDirs.push(root);
		mkdirSync(join(root, "sub"));
		writeFileSync(join(root, "sub", "sub.txt"), "x");
		for (const query of ["", "sub"])
			expect(
				(await searchRemoteFiles(localShell(), host, root, query)).items,
			).toEqual([{ path: "sub/sub.txt", kind: "file" }]);
	});

	test("tmux sessions are read without a UTF-8 locale, also with two clients", async () => {
		const two = makeMockRunner(() => ({
			code: 0,
			stdout: "$0\tdev\t1\t2\t1700000000\t/srv\n",
			stderr: "",
		}));
		expect((await listRemoteSessions(two, host))[0]).toMatchObject({
			name: "dev",
			attached: true,
		});
		expect(two.calls[0]!.args.at(-1)).toContain("tmux -u list-sessions");
	});

	test("a probe of the old address does not change a host that was edited", async () => {
		const gate = Promise.withResolvers<void>();
		const runner = makeMockRunner(async (req) => {
			await gate.promise;
			return req.bin === "ssh-keyscan"
				? { code: 0, stdout: `${SAMPLE_ED25519_PUB_LINE}\n`, stderr: "" }
				: { code: 0, stdout: "__PULSAR_SSH_OK__\nLinux\n", stderr: "" };
		});
		const pool = new SshPoolProvider([host], { runner });
		const refresh = pool.refreshHost(host.id);
		pool.setHosts([{ ...host, host: "new.example.com" }]);
		gate.resolve();
		await refresh;
		expect(pool.getHostState(host.id)).toEqual({
			host: { ...host, host: "new.example.com" },
			status: "unknown",
			sessions: [],
		});
	});

	test("SshPoolProvider integrates with CompositePool for ssh:<hostId> routing", async () => {
		const runner = makeMockRunner((req) => {
			const cmd = req.args.at(-1) ?? "";
			if (cmd.includes("__PULSAR_SSH_OK__")) {
				return { code: 0, stdout: "__PULSAR_SSH_OK__\nLinux\n", stderr: "" };
			}
			if (cmd.includes("list-sessions")) {
				return {
					code: 0,
					stdout: "$0\tdev\t1\t0\t1700000000\t/srv/app\n",
					stderr: "",
				};
			}
			if (cmd.includes("printf 'd\\t%s\\n'")) {
				return { code: 0, stdout: "f\tssh-file.ts\n", stderr: "" };
			}
			if (cmd.includes("head -c")) {
				return { code: 0, stdout: "from-ssh", stderr: "" };
			}
			if (cmd.includes("git ls-files")) {
				return { code: 0, stdout: "src/ssh.ts\n", stderr: "" };
			}
			if (cmd.includes("status --porcelain=v1 -b")) {
				return {
					code: 0,
					stdout: statusOutput("feat", " M src/ssh.ts"),
					stderr: "",
				};
			}
			if (cmd.includes(" diff ")) {
				return { code: 0, stdout: "+ssh diff\n", stderr: "" };
			}
			return { code: 0, stdout: "", stderr: "" };
		});

		const sshPool = new SshPoolProvider([host], { runner });
		expect(sshPool.machineId).toBe("ssh:devbox");
		await sshPool.refreshHost("devbox");

		const comp = new CompositePool([
			{ id: "mesh", pool: makeFakeMeshPool() },
			{ id: "ssh", pool: sshPool },
		]);

		expect(comp.machines().map((m) => m.machineId)).toEqual([
			"mesh1",
			"ssh:devbox",
		]);
		expect(comp.agents().map((a) => a.id)).toEqual([
			"mesh1/a1",
			"ssh:devbox/dev",
		]);

		const sshTree = await comp.attachments.tree("ssh:devbox/dev", "");
		expect(sshTree.entries.map((e) => e.name)).toEqual(["ssh-file.ts"]);

		const meshTree = await comp.attachments.tree("mesh1/a1", "");
		expect(meshTree.entries.map((e) => e.name)).toEqual(["mesh.txt"]);

		const sshRead = await comp.attachments.read("ssh:devbox/dev", "a.ts");
		expect(sshRead.text).toBe("from-ssh");

		const sshFiles = await comp.attachments.files("ssh:devbox/dev", "ssh");
		expect(sshFiles.items.map((i) => i.path)).toEqual(["src/ssh.ts"]);

		const changes = await comp.changes.summary("ssh:devbox/dev", "worktree");
		expect(changes.available).toBe(true);
		expect(changes.branch).toBe("feat");

		const fileDiff = await comp.changes.file(
			"ssh:devbox/dev",
			"worktree",
			"src/ssh.ts",
		);
		expect(fileDiff.patch).toContain("+ssh diff");
	});
});

describe("HTTP routes, RPC handlers, and CLI commands", () => {
	test("HTTP & RPC CRUD, validation, probe, and dormancy lifecycle", async () => {
		const tmp = makeTmpDir();
		const cmDir = join(tmp, "cm");
		const runner = makeMockRunner((req) => {
			if (req.bin === "ssh-keyscan") {
				return { code: 0, stdout: `${SAMPLE_ED25519_PUB_LINE}\n`, stderr: "" };
			}
			return {
				code: 0,
				stdout: "__PULSAR_SSH_OK__\nDarwin 24.0.0 arm64\n",
				stderr: "",
			};
		});

		const plugin = createSshPlugin({ runner, controlDir: cmDir });
		const harness = makeHarnessContext();
		const cleanup = await plugin.daemon!(harness.ctx);

		const route = harness.getAll<HttpRouteContribution>(HTTP_ROUTE)[0]!;
		const callHttp = (method: string, path: string, body?: unknown) =>
			route.fetch(
				new Request(`http://localhost/api/plugins/ssh${path}`, {
					method,
					...(body !== undefined
						? {
								body: JSON.stringify(body),
								headers: { "Content-Type": "application/json" },
							}
						: {}),
				}),
				{
					pluginId: "ssh" as PluginId,
					principal: { kind: "terminal" },
					session: null,
					path,
					params: {},
				},
			);

		// Initially dormant
		expect(harness.getAll(POOL)).toHaveLength(0);

		// Reject secret fields and flag injection via HTTP
		const badSecret = await callHttp("POST", "/hosts", {
			id: "bad",
			target: "alice@example.com",
			password: "nope",
		});
		expect(badSecret.status).toBe(400);

		const badFlag = await callHttp("POST", "/hosts", {
			id: "bad",
			target: "-oProxyCommand=id",
		});
		expect(badFlag.status).toBe(400);

		// Add valid host -> POOL activates
		const addRes = await callHttp("POST", "/hosts", {
			id: "devbox",
			target: "alice@example.com",
			port: 2202,
			identityFile: "~/.ssh/id_ed25519",
		});
		expect(addRes.status).toBe(201);
		expect(harness.getAll(POOL)).toHaveLength(1);

		// List hosts
		const listRes = await callHttp("GET", "/hosts");
		const listJson = (await listRes.json()) as {
			hosts: Array<{ id: string; machineId: string; status: string }>;
		};
		expect(listJson.hosts).toHaveLength(1);
		expect(listJson.hosts[0]!.machineId).toBe("ssh:devbox");

		// Test host & fingerprint
		const testRes = await callHttp("POST", "/hosts/devbox/test");
		expect(testRes.status).toBe(200);
		const testJson = (await testRes.json()) as {
			ok: boolean;
			hostKeyFingerprint: string;
		};
		expect(testJson.ok).toBe(true);
		expect(testJson.hostKeyFingerprint.startsWith("SHA256:")).toBe(true);

		// Check RPC handlers directly
		const rpcs = new Map(
			harness.getAll<RpcContribution>(RPC).map((r) => [r.method, r]),
		);
		const rpcList = (await rpcs.get("hosts.list")!.handler(
			{},
			{
				principal: { kind: "terminal" },
				signal: new AbortController().signal,
			},
		)) as { hosts: Array<{ id: string; status: string }> };
		expect(rpcList.hosts[0]!.status).toBe("online");

		const rpcRm = (await rpcs.get("hosts.remove")!.handler(
			{ id: "devbox" },
			{
				principal: { kind: "terminal" },
				signal: new AbortController().signal,
			},
		)) as { removed: boolean };
		expect(rpcRm.removed).toBe(true);
		// Back to dormant with zero hosts
		expect(harness.getAll(POOL)).toHaveLength(0);

		// CLI command contribution check
		const cliCmds = harness.getAll(CLI_COMMAND);
		expect(cliCmds).toHaveLength(1);
		await cleanup?.();
	});

	test("CLI add, ls, test, rm commands", async () => {
		const parsed = parseSshAddArgs([
			"prod",
			"deploy@example.com",
			"-i",
			"~/.ssh/prod_key",
			"-p",
			"2222",
		]);
		expect(parsed.id).toBe("prod");
		expect(parsed.user).toBe("deploy");
		expect(parsed.host).toBe("example.com");
		expect(parsed.identityFile).toBe("~/.ssh/prod_key");
		expect(parsed.port).toBe(2222);

		expect(() => parseSshAddArgs(["bad", "-oProxyCommand=id"])).toThrow();

		const store = new Map<string, SshHostConfig>();
		const mockCtx = {
			call: async <T>(method: string, params: Record<string, unknown> = {}) => {
				if (method === "plugin.ssh.hosts.add") {
					const h = validateSshHostInput(params);
					store.set(h.id, h);
					return { host: h } as T;
				}
				if (method === "plugin.ssh.hosts.list") {
					return { hosts: [...store.values()] } as T;
				}
				if (method === "plugin.ssh.hosts.test") {
					const h = store.get(String(params.id));
					return {
						ok: Boolean(h),
						reachable: Boolean(h),
						hostId: String(params.id),
						target: h ? `${h.user ? `${h.user}@` : ""}${h.host}` : "",
						latencyMs: 12,
						hostKeyFingerprint: "SHA256:abc",
					} as T;
				}
				if (method === "plugin.ssh.hosts.remove") {
					return { removed: store.delete(String(params.id)) } as T;
				}
				throw new Error(`unexpected ${method}`);
			},
		};

		const out: string[] = [];
		const err: string[] = [];
		const io = {
			out: (l: string) => out.push(l),
			err: (l: string) => err.push(l),
		};

		expect(
			await runSshCli(
				["add", "box1", "alice@example.com", "-i", "~/.ssh/id", "-p", "22"],
				mockCtx,
				io,
			),
		).toBe(0);
		expect(await runSshCli(["ls"], mockCtx, io)).toBe(0);
		expect(out.some((l) => l.includes("box1"))).toBe(true);

		expect(await runSshCli(["test", "box1"], mockCtx, io)).toBe(0);
		expect(out.some((l) => l.includes("OK box1"))).toBe(true);

		expect(await runSshCli(["rm", "box1"], mockCtx, io)).toBe(0);
		expect(await runSshCli(["rm", "box1"], mockCtx, io)).toBe(1);
		expect(err.some((l) => l.includes("not found"))).toBe(true);
	});

	test("host edits are not lost or mixed, and a test finds the tmux sessions", async () => {
		const runner = makeMockRunner((req) => {
			const cmd = req.args.at(-1) ?? "";
			const stdout = cmd.includes("__PULSAR_SSH_OK__")
				? "__PULSAR_SSH_OK__\nLinux\n"
				: cmd.includes("list-sessions")
					? "$0\tdev\t1\t0\t1700000000\t/srv/app\n"
					: "";
			return { code: 0, stdout, stderr: "" };
		});
		const harness = makeHarnessContext();
		const stop = await createSshPlugin({ runner, controlDir: makeTmpDir() })
			.daemon!(harness.ctx);
		const call = (method: string, params: Record<string, unknown> = {}) =>
			harness
				.getAll<RpcContribution>(RPC)
				.find((r) => r.method === method)!
				.handler(params, {} as never) as Promise<Record<string, unknown>>;
		const hosts = async () =>
			(await call("hosts.list")).hosts as Record<string, unknown>[];

		await Promise.all([
			call("hosts.add", { id: "one", target: "one.example.com" }),
			call("hosts.add", { id: "two", target: "two.example.com" }),
		]);
		expect((await hosts()).map((h) => h.id)).toEqual(["one", "two"]);

		await call("hosts.test", { id: "one" });
		const pool = harness.getAll<SshPoolProvider>(POOL)[0]!;
		expect(pool.agents().map((a) => a.id)).toEqual(["ssh:one/dev"]);
		expect((await hosts())[0]).toMatchObject({ remoteUname: "Linux" });

		await call("hosts.add", { id: "one", target: "new.example.com" });
		const edited = (await hosts())[0]!;
		expect(edited).toMatchObject({ host: "new.example.com" });
		expect(edited).not.toHaveProperty("remoteUname");
		expect(edited).not.toHaveProperty("latencyMs");
		if (typeof stop === "function") await stop();
	});
});

describe("ssh runner", () => {
	test("a timeout ends the call when a child of ssh keeps the output open", async () => {
		const start = Date.now();
		const res = await spawnSshRunner.exec({
			bin: "sh" as "ssh",
			args: ["-c", "echo out; sleep 6 & exec sleep 6"],
			timeoutMs: 200,
		});
		expect(res).toMatchObject({ timedOut: true, stdout: "out\n" });
		expect(Date.now() - start).toBeLessThan(4000);
	});

	test("ssh accepts a control folder with a space", () => {
		const args = buildSshArgs(
			validateSshHostInput({ id: "box", target: "example.com" }),
			undefined,
			{ controlDir: "/tmp/a b", disablePty: true },
		);
		const r = spawnSync("ssh", ["-G", "-F", "/dev/null", ...args], {
			encoding: "utf8",
		});
		expect(r.stderr).toBe("");
		expect(r.stdout).toMatch(/^controlpath [\\/]tmp[\\/]a b[\\/][0-9a-f]+$/m);
	});

	test("ssh.exe is found on Windows", async () => {
		const dir = makeTmpDir();
		writeFileSync(join(dir, "ssh.exe"), "");
		const platform = Object.getOwnPropertyDescriptor(process, "platform")!;
		const path = process.env.PATH;
		Object.defineProperty(process, "platform", { ...platform, value: "win32" });
		process.env.PATH = dir;
		try {
			expect(await spawnSshRunner.which!("ssh")).toBe(join(dir, "ssh.exe"));
		} finally {
			process.env.PATH = path;
			Object.defineProperty(process, "platform", platform);
		}
	});
});
