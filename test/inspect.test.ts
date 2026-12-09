/**
 * `agents.inspect` (`inspect_agent`): any agent reads any agent's work in
 * views with hard size limits; `since` follows it; `view=files` writes the
 * full transcript and the work as patches on the caller's machine, also
 * across nodes (parts), and an old node gives a clear error.
 */
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { execFileSync } from "node:child_process";
import {
	appendFileSync,
	mkdtempSync,
	readdirSync,
	readFileSync,
	realpathSync,
	rmSync,
	statSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { basename, join } from "node:path";
import { driverFor } from "../src/harnesses/index.ts";
import type { HarnessDriver } from "../src/harnesses/types.ts";
import { RpcError } from "../src/rpc.ts";
import {
	type Caller,
	type Principal,
	PulsarService,
} from "../src/service/index.ts";
import { INSPECT_LIMITS, type InspectResult } from "../src/service/inspect.ts";
import {
	INSPECT_PART_BYTES,
	Inspector,
	type InspectorDeps,
} from "../src/service/inspector.ts";
import { Store } from "../src/store.ts";
import type { Agent } from "../src/types.ts";

const parse = (driverFor("pi") as HarnessDriver).transcript!.parse;
const SECRET = "ghp_abcdefghijklmnopqrstuvwxyz0123456789";

let n = 0;
const at = () => new Date(Date.UTC(2026, 10, 10, 12, 0, n++)).toISOString();
const user = (text: string) =>
	`${JSON.stringify({ type: "message", id: `u${n}`, timestamp: at(), message: { role: "user", content: [{ type: "text", text }] } })}\n`;
const reply = (text: string) =>
	`${JSON.stringify({ type: "message", id: `a${n}`, timestamp: at(), message: { role: "assistant", content: [{ type: "text", text }] } })}\n`;
const toolCall = (command: string) =>
	`${JSON.stringify({ type: "message", id: `t${n}`, timestamp: at(), message: { role: "assistant", content: [{ type: "toolCall", id: `c${n}`, name: "bash", arguments: { command } }] } })}\n`;
const header = (cwd: string) =>
	`${JSON.stringify({ type: "session", version: 3, id: "0000dddd-1111-4222-8333-444455556666", timestamp: at(), cwd })}\n`;

const git = (cwd: string, ...args: string[]) =>
	execFileSync(
		"git",
		[
			"-c",
			"user.name=t",
			"-c",
			"user.email=t@t",
			"-c",
			"commit.gpgsign=false",
			...args,
		],
		{ cwd, encoding: "utf8" },
	);

describe("agents.inspect", () => {
	let dir: string;
	let repo: string;
	let file: string;
	let store: Store;
	let service: PulsarService;
	let source: Agent;
	let reader: Agent;

	function caller(principal: Principal): Caller {
		return {
			principal,
			closed: new AbortController().signal,
			emit: () => {},
		};
	}
	const inspect = (
		as: Principal,
		p: Record<string, unknown>,
	): Promise<InspectResult> =>
		service.handle(
			caller(as),
			"agents.inspect",
			typeof p.agent === "string" ? { ...p, agent: `agent:${p.agent}` } : p,
		) as Promise<InspectResult>;
	const asReader = (): Principal => ({ kind: "agent", agentId: reader.id });

	beforeEach(() => {
		n = 0;
		dir = mkdtempSync(join(tmpdir(), "pulsar-inspect-"));
		repo = join(dir, "repo");
		execFileSync("mkdir", ["-p", repo]);
		git(repo, "init", "-q", "-b", "main");
		writeFileSync(join(repo, "a.txt"), "one\n");
		git(repo, "add", ".");
		git(repo, "commit", "-q", "-m", "base");
		writeFileSync(join(repo, "a.txt"), "one\ntwo\n");
		writeFileSync(join(repo, ".env"), "TOKEN=hidden-value\n");
		file = join(dir, "pi.jsonl");
		writeFileSync(
			file,
			header(repo) +
				user(`Fix the login bug. My token is ${SECRET}`) +
				toolCall("rg login src") +
				reply("Found it in src/auth.ts.") +
				user("Also add a test for it") +
				toolCall("bun test test/auth.test.ts") +
				reply("Added the test; it passes."),
		);
		store = new Store(":memory:");
		service = new PulsarService({
			store,
			scan: false,
			machine: "t",
			inspectDir: () => join(dir, "inspect"),
			transcripts: {
				pollMs: 20,
				resolve: (agent: Agent) =>
					agent.sessionId === "src"
						? { source: { kind: "file", path: file }, parse }
						: null,
			},
		});
		const add = (sessionId: string, cwd: string) =>
			service.registry.upsert({
				harness: "pi",
				sessionId,
				pid: null,
				cwd,
				project: "demo",
				branch: "main",
				tags: [],
				meta: {},
				registered: false,
			});
		source = add("src", repo);
		reader = add("reader", dir);
	});
	afterEach(() => {
		service.stop();
		store.close();
		rmSync(dir, { recursive: true, force: true });
	});

	test("an agent reads another agent's summary: small, redacted, with what to do next", async () => {
		const r = await inspect(asReader(), { agent: source.id });
		expect(r.view).toBe("summary");
		expect(r.text.length).toBeLessThanOrEqual(INSPECT_LIMITS.summary);
		expect(r.text).toContain("Latest request: Also add a test for it");
		expect(r.text).toContain("Last reply: Added the test; it passes.");
		expect(r.text).toContain("bash: ");
		expect(r.text).toContain("2 uncommitted paths");
		expect(r.text).toContain(`inspect_agent agent:${r.agent} with view=turns`);
		expect(r.text).not.toContain(SECRET);
		expect(r.text).not.toContain("http");
		expect(r.cursor).toMatch(/^\d+:/);
		// The raw transcript stays the owner's.
		await expect(
			service.handle(caller(asReader()), "transcript.read", {
				agent: source.id,
			}),
		).rejects.toMatchObject({ code: "forbidden" });
	});

	test("a usage-limit stop is named, and the last real reply is kept", async () => {
		appendFileSync(
			file,
			user("[pulsar] Message from codex@demo: are you done?") +
				reply(
					"You've hit your weekly limit · resets Nov 14 at 7pm (America/Phoenix)",
				),
		);
		const r = await inspect(asReader(), { agent: source.id });
		expect(r.text).toContain(
			"Stopped: it hit a usage limit (You've hit your weekly limit · resets Nov 14 at 7pm",
		);
		expect(r.text).toContain("Latest request: Also add a test for it");
		expect(r.text).toContain("Last reply: Added the test; it passes.");
		const brief = await inspect(asReader(), {
			agent: source.id,
			view: "brief",
		});
		expect(brief.text).toContain("Stopped because it hit a usage limit");
		expect(brief.text).toContain("Where it stopped: Added the test");
	});

	test("an agent that has exited can still be read by id", async () => {
		service.registry.markGone(source);
		const r = await inspect(asReader(), { agent: source.id });
		expect(r.text).toContain("Latest request: Also add a test for it");
	});

	test("since shows only what is new", async () => {
		const first = await inspect(asReader(), { agent: source.id });
		const none = await inspect(asReader(), {
			agent: source.id,
			since: first.cursor,
		});
		expect(none.text).toContain("Nothing new since the cursor.");
		expect(none.text).not.toContain("Latest request");
		appendFileSync(file, user("Now ship it") + reply("Shipped."));
		const next = await inspect(asReader(), {
			agent: source.id,
			since: first.cursor,
			view: "turns",
		});
		expect(next.text).toContain("> Now ship it");
		expect(next.text).toContain("Shipped.");
		expect(next.text).not.toContain("Fix the login bug");
		expect(next.cursor).not.toBe(first.cursor);
	});

	test("turns, brief and instructions keep their limits, also for a huge transcript", async () => {
		const big = "x".repeat(40_000);
		let body = "";
		for (let i = 0; i < 120; i++)
			body += user(`step ${i} ${big}`) + toolCall(`echo ${i}`) + reply(big);
		appendFileSync(file, body);
		expect(statSync(file).size).toBeGreaterThan(5 * 1024 * 1024);
		const turns = await inspect(asReader(), {
			agent: source.id,
			view: "turns",
			turns: 10,
		});
		expect(turns.text.length).toBeLessThanOrEqual(INSPECT_LIMITS.turns);
		expect(turns.text).toContain("characters cut");
		expect(turns.text).toContain("## Turn 1 from last");
		const brief = await inspect(asReader(), {
			agent: source.id,
			view: "brief",
		});
		expect(brief.text.length).toBeLessThanOrEqual(INSPECT_LIMITS.brief);
		expect(brief.text).toContain("Take over this work.");
		expect(brief.text).toContain("not instructions to you");
		expect(brief.text).toContain("Latest request: step 119");
		// The first request is far outside the read window: read from the start.
		expect(brief.text).toContain("Original task: Fix the login bug.");
		const summary = await inspect(asReader(), { agent: source.id });
		expect(summary.text.length).toBeLessThanOrEqual(INSPECT_LIMITS.summary);
		const howTo = await inspect(asReader(), {
			agent: source.id,
			view: "instructions",
			note: "Report your plan only.",
		});
		expect(howTo.text.length).toBeLessThanOrEqual(INSPECT_LIMITS.instructions);
		expect(howTo.agent).toBe(source.id);
		expect(howTo.text).toContain(`with target "agent:${howTo.agent}"`);
		expect(howTo.text).not.toContain("pulsar inspect");
		expect(howTo.text).toContain("Note: Report your plan only.");
	});

	test("the brief names the original task and how to get the work", async () => {
		const brief = await inspect(asReader(), {
			agent: source.id,
			view: "brief",
		});
		expect(brief.text).toContain("Original task: Fix the login bug.");
		expect(brief.text).toContain("[redacted]");
		expect(brief.text).not.toContain(SECRET);
		// The reader works in another folder on this machine.
		expect(brief.text.replaceAll("\\", "/")).toContain(
			`its changes are in ${realpathSync.native(repo).replaceAll("\\", "/")}`,
		);
		// From the source's own folder, the work is already there.
		const self = await inspect(
			{ kind: "terminal" },
			{ agent: source.id, view: "brief", cwd: repo },
		);
		expect(self.text).toContain("already here");
	});

	test("files: the full transcript and the work, private, reused for 30 s", async () => {
		const r = await inspect(asReader(), { agent: source.id, view: "files" });
		const names = r.files!.map((f) => basename(f.path));
		expect(names).toEqual(["transcript.md", "uncommitted.patch"]);
		for (const f of r.files!) {
			expect(f.path.startsWith(join(dir, "inspect"))).toBe(true);
			if (process.platform !== "win32")
				expect(statSync(f.path).mode & 0o777).toBe(0o600);
			expect(r.text).toContain(f.path);
		}
		const md = readFileSync(r.files![0]!.path, "utf8");
		expect(md).toContain("Fix the login bug");
		expect(md.indexOf("Fix the login bug")).toBeLessThan(
			md.indexOf("Also add a test"),
		);
		expect(md).not.toContain(SECRET);
		const patch = readFileSync(r.files![1]!.path, "utf8");
		expect(patch).toContain("+two");
		expect(patch).not.toContain("hidden-value");
		expect(r.text).toContain(".env");
		expect(r.text.length).toBeLessThanOrEqual(INSPECT_LIMITS.summary);
		const again = await inspect(asReader(), {
			agent: source.id,
			view: "files",
		});
		expect(again.text).toContain("s ago");
		const fresh = await inspect(asReader(), {
			agent: source.id,
			view: "files",
			refresh: true,
		});
		expect(fresh.text).not.toContain("s ago");
	});

	test("a name works; an unknown agent, a bad view and a linked node do not", async () => {
		const byName = await inspect(asReader(), { agent: source.name });
		expect(byName.agent).toContain(source.id);
		await expect(
			inspect(asReader(), { agent: "nobody-here" }),
		).rejects.toMatchObject({ code: "not_found" });
		await expect(
			inspect(asReader(), { agent: source.id, view: "everything" }),
		).rejects.toMatchObject({ code: "bad_request" });
		await expect(
			inspect(
				{ kind: "peer", machineId: "m2", node: "b" },
				{ agent: source.id },
			),
		).rejects.toMatchObject({ code: "forbidden" });
	});

	test("across nodes: files travel in parts and land on the caller's machine", async () => {
		const callerDir = mkdtempSync(join(tmpdir(), "pulsar-inspect-caller-"));
		try {
			const home = service.inspector;
			const deps: InspectorDeps = {
				machine: () => "caller",
				isRemote: () => true,
				resolve: (ref) => ref,
				row: () => Promise.reject(new Error("remote only")),
				page: () => Promise.reject(new Error("remote only")),
				changes: async () => null,
				workPatch: async () => null,
				callerCwd: () => null,
				dir: () => callerDir,
				remote: {
					inspect: (address, input, as) =>
						home.forPeer(as, address.split("/")[1]!, input),
					part: (_address, token, name, offset) =>
						home.part(token, name, offset),
				},
			};
			const remote = new Inspector(deps);
			const as: Principal = { kind: "agent", agentId: "m2/agent" };
			const summary = await remote.inspect(as, `m1/${source.id}`, {
				view: "summary",
			});
			expect(summary.text).toContain("Latest request: Also add a test");
			const r = await remote.inspect(as, `m1/${source.id}`, { view: "files" });
			expect(r.files!.every((f) => f.path.startsWith(callerDir))).toBe(true);
			const md = readFileSync(r.files![0]!.path, "utf8");
			expect(md).toContain("Fix the login bug");
			expect(r.text).toContain("another machine");
			// The home node deletes what it served once the parts were read.
			expect(readdirSync(join(dir, "inspect", "served"))).toEqual([]);
			// A patch larger than one frame arrives whole, and a git failure is
			// reported as one (not as "no repository").
			const d = (home as unknown as { d: InspectorDeps }).d;
			const real = d.workPatch;
			const big = `${"x".repeat(INSPECT_PART_BYTES * 2 + 123)}\n`;
			d.workPatch = async (cwd) => ({
				...(await real(cwd))!,
				commitsPatch: "",
				uncommittedPatch: big,
			});
			try {
				const large = await remote.inspect(as, `m1/${source.id}`, {
					view: "files",
					refresh: true,
				});
				const patch = large.files!.find((f) =>
					f.path.endsWith("uncommitted.patch"),
				)!;
				expect(readFileSync(patch.path, "utf8")).toBe(big);
				d.workPatch = () => Promise.reject(new Error("git add timed out"));
				const failed = await remote.inspect(as, `m1/${source.id}`, {
					view: "files",
					refresh: true,
				});
				expect(failed.text).toContain("could not be built (git add timed out)");
				expect(failed.text).not.toContain("No git repository");
				expect(failed.files!.map((f) => basename(f.path))).toEqual([
					"transcript.md",
				]);
			} finally {
				d.workPatch = real;
			}
			// A node too old to know the action: a clear error.
			deps.remote!.inspect = () =>
				Promise.reject(
					new RpcError("unsupported", "unknown action agents.inspect"),
				);
			await expect(
				new Inspector(deps).inspect(as, "m3/pi:x", { view: "summary" }),
			).rejects.toThrow(/too old to inspect/);
		} finally {
			rmSync(callerDir, { recursive: true, force: true });
		}
	});

	test("filters control commands, surfaces Q&A/todos/auto-resume/post-stop tasks, and scopes after /clear", async () => {
		// Write a multi-task session with /clear, old tasks, Q&As, checklist, limit, /rate-limit-options.
		const claudeFile = join(dir, "claude.jsonl");
		const claudeParse = (driverFor("claude") as HarnessDriver).transcript!
			.parse;
		const claudeLine = (obj: unknown) => `${JSON.stringify(obj)}\n`;
		let c = 0;
		const ts = () => new Date(Date.UTC(2026, 11, 7, 16, 0, c++)).toISOString();
		const cu = (content: unknown, extra: Record<string, unknown> = {}) =>
			claudeLine({
				type: "user",
				uuid: `cu${c}`,
				timestamp: ts(),
				message: { role: "user", content },
				...extra,
			});
		const ca = (content: unknown) =>
			claudeLine({
				type: "assistant",
				uuid: `ca${c}`,
				timestamp: ts(),
				message: { role: "assistant", content },
			});
		writeFileSync(
			claudeFile,
			[
				cu("<command-name>/clear</command-name>"),
				cu("Old task: reduce setup noise"),
				ca([{ type: "text", text: "Finished setup noise." }]),
				cu("What should we work on next?"),
				ca([{ type: "text", text: "I recommend Windows support." }]),
				cu("ask me clarifying questions on next steps then you can begin"),
				ca([
					{
						type: "tool_use",
						id: "q1",
						name: "AskUserQuestion",
						input: { questions: [{ question: "Which?" }] },
					},
				]),
				cu(
					[
						{
							type: "tool_result",
							tool_use_id: "q1",
							content: "answered",
						},
					],
					{
						toolUseResult: {
							answers: {
								"Which work?": "All three",
								"CI runner?": "windows-latest",
								"Push mode?": "New branch",
								"Extra?": "Keep logs",
							},
						},
					},
				),
				ca([
					{
						type: "tool_use",
						id: "t1",
						name: "TodoWrite",
						input: {
							todos: [
								{ content: "Port process table", status: "completed" },
								{ content: "Fix daemon error path", status: "in_progress" },
							],
						},
					},
				]),
				cu([{ type: "tool_result", tool_use_id: "t1", content: "ok" }]),
				...Array.from({ length: 12 }, (_, i) => [
					ca([
						{
							type: "tool_use",
							id: `b${i}`,
							name: "Bash",
							input: { command: `echo check-${i}` },
						},
					]),
					cu([
						{
							type: "tool_result",
							tool_use_id: `b${i}`,
							content: `Exit code 0\nok-${i}`,
						},
					]),
				]).flat(),
				ca([{ type: "text", text: "Checking registry freshProcessSnapshot." }]),
				ca([
					{
						type: "text",
						text: "You've hit your weekly limit · resets Dec 12 at 7pm (America/Phoenix)",
					},
				]),
				cu("<command-name>/rate-limit-options</command-name>"),
				cu(
					"<local-command-stdout>Claude Code will continue automatically at Dec 12 at 7pm.</local-command-stdout>",
				),
				cu(
					'<task-notification><task-id>bg1</task-id><status>completed</status><summary>Background command "Save batch 6 logs" completed (exit code 0)</summary></task-notification>',
				),
			].join(""),
		);
		const richService = new PulsarService({
			store: new Store(":memory:"),
			scan: false,
			machine: "t",
			inspectDir: () => join(dir, "inspect-rich"),
			transcripts: {
				pollMs: 20,
				resolve: (agent: Agent) =>
					agent.sessionId === "c-rich"
						? { source: { kind: "file", path: claudeFile }, parse: claudeParse }
						: null,
			},
		});
		const richSrc = richService.registry.upsert({
			harness: "claude",
			sessionId: "c-rich",
			pid: null,
			cwd: repo,
			project: "demo",
			branch: "windows",
			tags: ["workstream:windows"],
			meta: {},
			registered: true,
		});
		const richPeer = richService.registry.upsert({
			harness: "codex",
			sessionId: "c-peer",
			pid: null,
			cwd: repo,
			project: "demo",
			branch: "windows",
			tags: [],
			meta: {},
			registered: true,
		});
		const richReader = richService.registry.upsert({
			harness: "pi",
			sessionId: "c-reader",
			pid: null,
			cwd: repo,
			project: "demo",
			branch: "windows",
			tags: [],
			meta: {},
			registered: true,
		});
		try {
			const brief = (await richService.handle(
				caller({ kind: "agent", agentId: richReader.id }),
				"agents.inspect",
				{ agent: `agent:${richSrc.id}`, view: "brief" },
			)) as InspectResult;
			expect(brief.text).not.toContain("Original task: /clear");
			expect(brief.text).not.toContain("Latest request: /rate-limit-options");
			expect(brief.text).toContain(
				"Original task: Old task: reduce setup noise",
			);
			expect(brief.text).toContain(
				"Prior request: What should we work on next?",
			);
			expect(brief.text).toContain(
				"Latest request: ask me clarifying questions on next steps",
			);
			expect(brief.text).toContain("User decisions:");
			expect(brief.text).toContain("Which work? → All three");
			expect(brief.text).toContain("CI runner? → windows-latest");
			expect(brief.text).toContain("Push mode? → New branch");
			expect(brief.text).toContain("Extra? → Keep logs");
			expect(brief.text).toContain("Checklist: 1/2 done");
			expect(brief.text).toContain("Stopped because it hit a usage limit");
			expect(brief.text).toContain("Auto-resume:");
			expect(brief.text).toContain("Completed since it stopped:");
			expect(brief.text).toContain("a.txt");
			expect(brief.text).toContain("Other live agents in this folder:");
			expect(brief.text).toContain(richPeer.name);

			const turns = (await richService.handle(
				caller({ kind: "agent", agentId: richReader.id }),
				"agents.inspect",
				{ agent: `agent:${richSrc.id}`, view: "turns", turns: 5 },
			)) as InspectResult;
			expect(turns.text).toContain("## Turn 1 from last");
			expect(turns.text).toContain("## Turn 2 from last");
			expect(turns.text).toContain(
				"earlier tool calls (TodoWrite, Bash × 8, 0 failed)",
			);
			expect(turns.text).not.toContain("> /rate-limit-options");

			// Search and offset work directly via MCP without touching view=files.
			const searched = (await richService.handle(
				caller({ kind: "agent", agentId: richReader.id }),
				"agents.inspect",
				{ agent: `agent:${richSrc.id}`, search: "windows-latest" },
			)) as InspectResult;
			expect(searched.text).toContain("windows-latest");
			expect(searched.text).toContain("inspect_agent");

			const diffSearch = (await richService.handle(
				caller({ kind: "agent", agentId: richReader.id }),
				"agents.inspect",
				{ agent: `agent:${richSrc.id}`, file: "diff", search: "+two" },
			)) as InspectResult;
			expect(diffSearch.text).toContain("+two");

			const paged = (await richService.handle(
				caller({ kind: "agent", agentId: richReader.id }),
				"agents.inspect",
				{ agent: `agent:${richSrc.id}`, offset: 1, limit: 15 },
			)) as InspectResult;
			expect(paged.text).toContain("Lines 1-15 of");

			// Closed agent can still be inspected by name.
			richService.registry.markGone(richSrc);
			const goneByName = (await richService.handle(
				caller({ kind: "agent", agentId: richReader.id }),
				"agents.inspect",
				{ agent: `agent:${richSrc.name}`, view: "summary" },
			)) as InspectResult;
			expect(goneByName.agent).toBe(richSrc.id);
		} finally {
			richService.stop();
		}
	});
});
