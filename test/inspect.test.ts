import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import {
	appendFileSync,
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
import { driverFor } from "../src/harnesses/index.ts";
import type { HarnessDriver } from "../src/harnesses/types.ts";
import { INSPECT_LIMITS, type InspectResult } from "../src/inspect-views.ts";
import { RpcError } from "../src/rpc.ts";
import type { Caller, Principal, PulsarService } from "../src/service/index.ts";
import { searchInspectText } from "../src/service/inspect.ts";
import { Inspector } from "../src/service/inspector.ts";
import type { Agent } from "../src/types.ts";
import { g } from "./git-repo.ts";
import { createServiceRig } from "./http-harness.ts";
import {
	claudeAssistant,
	claudeToolResult,
	claudeToolUse,
	claudeUser,
	jsonl,
	piEntry,
	piSession,
	piToolCall,
} from "./transcript-builders.ts";

const parse = (driverFor("pi") as HarnessDriver).transcript!.parse;
const claudeParse = (driverFor("claude") as HarnessDriver).transcript!.parse;
const SECRET = "ghp_abcdefghijklmnopqrstuvwxyz0123456789";
let n = 0;
const at = () => new Date(Date.UTC(2026, 10, 10, 12, 0, n++)).toISOString();
const user = (text: string) =>
	`${JSON.stringify(piEntry("user", [{ type: "text", text }], { id: `u${n}`, timestamp: at() }))}\n`;
const reply = (text: string) =>
	`${JSON.stringify(piEntry("assistant", text, { id: `a${n}`, timestamp: at() }))}\n`;
const toolCall = (command: string) =>
	`${JSON.stringify(piEntry("assistant", [piToolCall(`c${n}`, "bash", { command })], { id: `t${n}`, timestamp: at() }))}\n`;

describe("agents.inspect", () => {
	let rig: ReturnType<typeof createServiceRig>;
	let [dir, repo, file, claudeFile] = ["", "", "", ""];
	let service: PulsarService;
	let [source, reader]: [Agent, Agent] = [undefined!, undefined!];

	const caller = (principal: Principal): Caller => ({
		principal,
		closed: new AbortController().signal,
		emit: () => {},
	});
	const inspect = (as: Principal, p: Record<string, unknown>) =>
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
		mkdirSync(repo, { recursive: true });
		g(repo, "init", "-q", "-b", "main");
		writeFileSync(join(repo, "a.txt"), "one\n");
		g(repo, "add", ".");
		g(repo, "commit", "-q", "-m", "base");
		writeFileSync(join(repo, "a.txt"), "one\ntwo\n");
		writeFileSync(join(repo, ".env"), "TOKEN=hidden-value\n");
		[file, claudeFile] = [join(dir, "pi.jsonl"), join(dir, "claude.jsonl")];
		writeFileSync(
			file,
			jsonl(piSession("0000dddd-1111-4222-8333-444455556666", { cwd: repo })) +
				user(`Fix the login bug. My token is ${SECRET}`) +
				toolCall("rg login src") +
				reply("Found it in src/auth.ts.") +
				user("Also add a test for it") +
				toolCall("bun test test/auth.test.ts") +
				reply("Added the test; it passes."),
		);
		rig = createServiceRig({
			machine: "t",
			service: {
				inspectDir: () => join(dir, "inspect"),
				transcripts: {
					pollMs: 20,
					resolve: (a: Agent) =>
						a.sessionId === "src"
							? { source: { kind: "file", path: file }, parse }
							: a.sessionId === "c-rich"
								? {
										source: { kind: "file", path: claudeFile },
										parse: claudeParse,
									}
								: null,
				},
			},
		});
		service = rig.service;
		source = rig.seedAgent({ sessionId: "src", cwd: repo });
		reader = rig.seedAgent({ sessionId: "reader", cwd: dir });
	});
	afterEach(() => {
		rig.close();
		rmSync(dir, { recursive: true, force: true });
	});

	test("summary, redaction, cursor, brief, files, limits & ACLs", async () => {
		const r = await inspect(asReader(), { agent: source.id });
		expect(r.view).toBe("summary");
		for (const s of [
			"Latest request: Also add a test for it",
			"Last reply: Added the test; it passes.",
			"bash: ",
			"2 uncommitted paths",
		])
			expect(r.text).toContain(s);
		expect(r.text).not.toContain(SECRET);
		await expect(
			service.handle(caller(asReader()), "transcript.read", {
				agent: source.id,
			}),
		).rejects.toMatchObject({ code: "forbidden" });
		expect(
			(await inspect(asReader(), { agent: source.id, since: r.cursor })).text,
		).toContain("Nothing new since the cursor.");

		appendFileSync(file, user("Now ship it") + reply("Shipped."));
		const next = await inspect(asReader(), {
			agent: source.id,
			since: r.cursor,
			view: "turns",
		});
		expect(next.text).toContain("> Now ship it");
		expect(next.text).not.toContain("Fix the login bug");
		await expect(
			inspect({ kind: "peer", machineId: "m2", node: "b" } as Principal, {
				agent: source.id,
			}),
		).rejects.toMatchObject({ code: "forbidden" });

		const brief0 = await inspect(asReader(), {
			agent: source.id,
			view: "brief",
		});
		expect(brief0.text).toContain("Original task: Fix the login bug.");
		expect(brief0.text).toContain("[redacted]");
		expect(brief0.text.replaceAll("\\", "/")).toContain(
			realpathSync.native(repo).replaceAll("\\", "/"),
		);

		const filesRes = await inspect(asReader(), {
			agent: source.id,
			view: "files",
		});
		expect(filesRes.files!.map((f) => basename(f.path))).toEqual([
			"transcript.md",
			"uncommitted.patch",
		]);
		for (const f of filesRes.files!)
			if (process.platform !== "win32")
				expect(statSync(f.path).mode & 0o777).toBe(0o600);
		expect(readFileSync(filesRes.files![0]!.path, "utf8")).not.toContain(
			SECRET,
		);
		const patch = readFileSync(filesRes.files![1]!.path, "utf8");
		expect(patch).toContain("+two");
		expect(patch).not.toContain("hidden-value");

		const big = "x".repeat(40_000);
		appendFileSync(
			file,
			Array.from(
				{ length: 8 },
				(_, i) => user(`step ${i} ${big}`) + toolCall(`echo ${i}`) + reply(big),
			).join(""),
		);
		const turns = await inspect(asReader(), {
			agent: source.id,
			view: "turns",
			turns: 8,
		});
		expect(turns.text.length).toBeLessThanOrEqual(INSPECT_LIMITS.turns);
		expect(turns.text).toContain("characters cut");
	});

	test("remote too-old error & Q&A/usage-limit//clear/search filtering", async () => {
		const callerDir = mkdtempSync(join(tmpdir(), "pulsar-inspect-caller-"));
		try {
			const remote = new Inspector({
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
					inspect: () =>
						Promise.reject(
							new RpcError("unsupported", "unknown action agents.inspect"),
						),
					part: (_addr, t, part, o) => service.inspector.part(t, part, o),
				},
			});
			await expect(
				remote.inspect({ kind: "agent", agentId: "m2/agent" }, "m3/pi:x", {
					view: "summary",
				}),
			).rejects.toThrow(/too old to inspect/);
		} finally {
			rmSync(callerDir, { recursive: true, force: true });
		}

		writeFileSync(
			claudeFile,
			jsonl(
				claudeUser("<command-name>/clear</command-name>"),
				claudeUser("Old task: reduce setup noise"),
				claudeAssistant("Finished setup noise."),
				claudeAssistant([
					claudeToolUse(
						"AskUserQuestion",
						{ questions: [{ question: "Which?" }] },
						"q1",
					),
				]),
				claudeUser([claudeToolResult("q1", "answered")], {
					toolUseResult: {
						answers: {
							"Which work?": "All three",
							"CI runner?": "windows-latest",
						},
					},
				}),
				claudeAssistant(
					"You've hit your weekly limit · resets Dec 12 at 7pm (America/Phoenix)",
				),
				claudeUser(
					"<local-command-stdout>Claude Code will continue automatically at Dec 12 at 7pm.</local-command-stdout>",
				),
			),
		);
		const richSrc = rig.seedAgent({
			harness: "claude",
			sessionId: "c-rich",
			cwd: repo,
			project: "demo",
			branch: "windows",
			registered: true,
		});
		const brief = await inspect(asReader(), {
			agent: richSrc.id,
			view: "brief",
		});
		for (const s of [
			"Original task: Old task: reduce setup noise",
			"Which work? → All three",
			"Stopped because it hit a usage limit",
			"Auto-resume:",
		])
			expect(brief.text).toContain(s);
		expect(
			(
				await inspect(asReader(), {
					agent: richSrc.id,
					search: "windows-latest",
				})
			).text,
		).toContain("windows-latest");
		expect(
			(
				await inspect(asReader(), {
					agent: richSrc.id,
					file: "diff",
					search: "+two",
				})
			).text,
		).toContain("+two");
	});
});

test("inspect search shows a match that is close to the previous one", () => {
	const lines = Array.from({ length: 30 }, (_, i) =>
		[10, 14, 25].includes(i + 1) ? "needle" : "hay",
	);
	const text = searchInspectText("a", "diff", lines.join("\n"), "needle");
	expect(text.match(/^\d+> /gm)).toEqual(["10> ", "14> ", "25> "]);
	expect(text.match(/^12: /gm)).toHaveLength(1);
	expect(text).toContain("(3 matching lines across 30 lines)");
	expect(text.split("\n---\n")).toHaveLength(2);
});
