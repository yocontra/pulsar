import { afterAll, beforeAll, expect, setDefaultTimeout, test } from "bun:test";
import { execFileSync } from "node:child_process";
import {
	mkdtempSync,
	readFileSync,
	rmSync,
	statSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { basename, join } from "node:path";
import { Federation } from "../src/federation/index.ts";
import { PoolMembers } from "../src/federation/members.ts";
import { driverFor } from "../src/harnesses/index.ts";
import type { HarnessDriver } from "../src/harnesses/types.ts";
import type { Caller } from "../src/service/caller.ts";
import { PulsarService } from "../src/service/index.ts";
import type { InspectResult } from "../src/service/inspect.ts";
import { Store } from "../src/store.ts";
import { HttpTransport } from "../src/transport/http.ts";
import { FakeTailnet } from "./fake-tailnet.ts";
import { cleanupRepos, g, gitRepo, tmpFolder } from "./git-repo.ts";
import { registration, until } from "./helpers.ts";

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

const OWNER = "me@example.com";
const parse = (driverFor("pi") as HarnessDriver).transcript!.parse;

interface Node {
	dir: string;
	store: Store;
	service: PulsarService;
	http: HttpTransport;
	fed: Federation;
}
const tailnet = new FakeTailnet();
const nodes: Node[] = [];
let transcript: string;

async function startNode(name: string): Promise<Node> {
	const dir = mkdtempSync(join(tmpdir(), `pulsar-inspectfed-${name}-`));
	const store = new Store(join(dir, "pulsar.db"));
	const service = new PulsarService({
		store,
		scan: false,
		machine: name,
		push: { keyFile: join(dir, "vapid.json") },
		approvals: { probe: () => null },
		inspectDir: () => join(dir, "inspect"),
		transcripts: {
			pollMs: 20,
			resolve: (agent) =>
				agent.name === "hotel"
					? { source: { kind: "file", path: transcript }, parse }
					: null,
		},
	});
	const http = new HttpTransport(service, {
		identity: tailnet.identity,
		owner: OWNER,
		hosts: ["127.0.0.1"],
		port: 0,
		webRoot: null,
		hub: { coalesceMs: 30 },
	});
	await http.listen();
	const fed = new Federation(service, {
		tailnet: tailnet.view(name),
		members: new PoolMembers(null),
		intervals: {
			discoverMs: 150,
			heartbeatMs: 200,
			missed: 5,
			coalesceMs: 30,
			linkIdleMs: 60_000,
			outboxTickMs: 40,
			receiptTickMs: 40,
			requestTimeoutMs: 2000,
		},
	});
	http.fed = fed;
	tailnet.add(name);
	tailnet.serve(name, http.app, http.port, 7337);
	service.start();
	await fed.start();
	const node = { dir, store, service, http, fed };
	nodes.push(node);
	return node;
}

function connect(node: Node, name: string, cwd: string) {
	const caller: Caller = {
		principal: { kind: "terminal" },
		closed: new AbortController().signal,
		emit: () => {},
	};
	node.service.attach(caller);
	node.service.setRole(caller, "extension");
	const id = node.service.registerAgent(
		caller,
		registration({ name, project: "demo", cwd }),
	).id;
	return { ...caller, principal: { kind: "agent" as const, agentId: id } };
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
	const homeAgent = connect(home, "hotel", repo).principal.agentId;
	reader = connect(relay, "reader", relay.dir);
	for (const n of nodes) await n.fed.discover();
	address = `${home.service.machineId}/${homeAgent}`;
	await until(() => relay.service.registry.find(address) !== undefined, 5000);
});

afterAll(async () => {
	for (const n of nodes) {
		await n.fed.stop();
		await n.http.close();
		n.service.stop();
		n.store.close();
		rmSync(n.dir, { recursive: true, force: true });
	}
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
