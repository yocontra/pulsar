import { afterAll, beforeAll, expect, setDefaultTimeout, test } from "bun:test";
import { execFileSync } from "node:child_process";
import { readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { basename, join } from "node:path";
import { driverFor } from "../src/harnesses/index.ts";
import type { HarnessDriver } from "../src/harnesses/types.ts";
import type { Caller } from "../src/service/caller.ts";
import type { InspectResult } from "../src/service/inspect.ts";
import { createFedHarness, type FedNode as Node } from "./fed-harness.ts";
import { cleanupRepos, g, gitRepo, tmpFolder } from "./git-repo.ts";
import { until } from "./helpers.ts";

/**
 * `inspect_agent` across machines: an agent on one node reads an agent on
 * another node through its home node, and `view=files` brings the full
 * transcript and a patch that applies in a clean clone onto the caller's
 * machine, in parts.
 */

setDefaultTimeout(30_000);

process.env.GIT_CONFIG_GLOBAL = "/dev/null";
process.env.GIT_CONFIG_NOSYSTEM = "1";
for (const k of ["AUTHOR", "COMMITTER"]) {
	process.env[`GIT_${k}_NAME`] = "t";
	process.env[`GIT_${k}_EMAIL`] = "t@example.com";
}

const parse = (driverFor("pi") as HarnessDriver).transcript!.parse;
const {
	startNode: startFed,
	stopAll,
	discoverAll,
	agent,
} = createFedHarness("inspectfed");
let transcript: string;

const startNode = (name: string) =>
	startFed(name, {
		service: (dir) => ({
			inspectDir: () => join(dir, "inspect"),
			transcripts: {
				pollMs: 20,
				resolve: (a) =>
					a.name === "hotel"
						? { source: { kind: "file", path: transcript }, parse }
						: null,
			},
		}),
	});

function connect(node: Node, name: string, cwd: string): Caller {
	const c = agent(node, { name, cwd });
	return {
		...c.caller,
		principal: { kind: "agent" as const, agentId: c.agent.id },
	};
}

let home: Node;
let relay: Node;
let repo: string;
let bare: string;
let address: string;
let reader: Caller;

beforeAll(async () => {
	home = await startNode("home");
	relay = await startNode("relay");
	bare = tmpFolder();
	g(bare, "init", "-q", "--bare");
	repo = gitRepo();
	g(repo, "remote", "add", "origin", bare);
	g(repo, "push", "-q", "-u", "origin", "HEAD:main");
	g(repo, "branch", "-q", "--set-upstream-to=origin/main");
	writeFileSync(join(repo, "b.txt"), "committed, not pushed\n");
	g(repo, "add", "b.txt");
	g(repo, "commit", "-q", "-m", "unpushed work");
	writeFileSync(join(repo, "a.txt"), "one\ntwo\nthree\nfour\n");
	writeFileSync(join(repo, "new.txt"), "untracked\n");
	transcript = join(home.dir, "hotel.jsonl");
	const line = (role: string, id: string, text: string) =>
		`${JSON.stringify({ type: "message", id, timestamp: "2026-11-10T12:00:00.000Z", message: { role, content: [{ type: "text", text }] } })}\n`;
	writeFileSync(
		transcript,
		line("user", "u1", "Port the parser to the new API") +
			line(
				"assistant",
				"a1",
				"Half done: the reader is ported, the writer is next.",
			),
	);
	const homeAgent = connect(home, "hotel", repo).principal;
	reader = connect(relay, "reader", relay.dir);
	await discoverAll();
	address = `${home.service.machineId}/${(homeAgent as { agentId: string }).agentId}`;
	await until(() => relay.service.registry.find(address) !== undefined, 5000);
});

afterAll(async () => {
	await stopAll();
	rmSync(bare, { recursive: true, force: true });
	cleanupRepos();
});

const inspect = (p: Record<string, unknown>) =>
	relay.service.handle(reader, "agents.inspect", p) as Promise<InspectResult>;

test("an agent reads another machine's agent, by address and by name", async () => {
	const r = await inspect({ agent: `agent:${address}` });
	expect(r.text).toContain("Latest request: Port the parser to the new API");
	expect(r.text).toContain("Last reply: Half done");
	expect(r.text).toContain("1 ahead");
	const byName = await inspect({ agent: "agent:hotel" });
	expect(byName.text).toContain("Port the parser");
	const brief = await inspect({ agent: `agent:${address}`, view: "brief" });
	expect(brief.text).toContain("it is on another machine");
});

test("view=files brings the transcript and a patch that applies in a clean clone", async () => {
	const r = await inspect({ agent: `agent:${address}`, view: "files" });
	const byName: Record<string, string> = Object.fromEntries(
		r.files!.map((f) => [basename(f.path), f.path]),
	);
	expect(Object.keys(byName).sort()).toEqual([
		"commits.patch",
		"transcript.md",
		"uncommitted.patch",
	]);
	for (const path of Object.values(byName)) {
		expect(path.startsWith(join(relay.dir, "inspect"))).toBe(true);
		if (process.platform !== "win32")
			expect(statSync(path).mode & 0o777).toBe(0o600);
	}
	expect(readFileSync(byName["transcript.md"]!, "utf8")).toContain(
		"Port the parser",
	);
	const clone = tmpFolder();
	execFileSync("git", ["clone", "-q", bare, clone]);
	g(clone, "am", "-q", byName["commits.patch"]!);
	g(clone, "apply", "--index", byName["uncommitted.patch"]!);
	expect(readFileSync(join(clone, "b.txt"), "utf8")).toBe(
		"committed, not pushed\n",
	);
	expect(readFileSync(join(clone, "a.txt"), "utf8")).toBe(
		"one\ntwo\nthree\nfour\n",
	);
	expect(readFileSync(join(clone, "new.txt"), "utf8")).toBe("untracked\n");
});
