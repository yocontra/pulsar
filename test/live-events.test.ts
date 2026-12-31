import { afterEach, beforeEach, expect, mock, spyOn, test } from "bun:test";
import {
	appendFileSync,
	chmodSync,
	mkdirSync,
	mkdtempSync,
	readFileSync,
	rmSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { delimiter, join } from "node:path";
import { driverFor } from "../src/harnesses/index.ts";
import type { Subscription } from "../src/http/wire.ts";
import { PulsarService } from "../src/service/index.ts";
import { Store } from "../src/store.ts";
import { EventHub } from "../src/transport/events.ts";
import { SubscriptionBody } from "../src/transport/http-schemas.ts";
import { cleanupReposAsync, g, gitRepo } from "./git-repo.ts";
import { restoreEnv } from "./helpers.ts";
import { claudeLine, rootsIn, write } from "./usage-fixtures.ts";

const OWNER = "me@x";
const NONE: Subscription = {
	expanded: [],
	window: null,
	session: null,
	query: null,
	results: null,
	receipts: [],
};
let [dir, store, service, hub]: [string, Store, PulsarService, EventHub] = [
	"",
	undefined!,
	undefined!,
	undefined!,
];

beforeEach(() => {
	dir = mkdtempSync(join(tmpdir(), "pulsar-live-"));
	store = new Store(join(dir, "pulsar.db"));
	service = new PulsarService({
		store,
		scan: false,
		machine: "studio",
		usage: { roots: () => rootsIn(dir) },
		changes: { pollMs: 50, debounceMs: 10 },
	});
	hub = new EventHub(service, { coalesceMs: 600_000, gitPollMs: 50 });
	hub.start();
});
afterEach(async () => {
	hub.stop();
	service.stop();
	store.close();
	rmSync(dir, { recursive: true, force: true });
	await cleanupReposAsync();
});

async function openStream() {
	const reader = hub.open(OWNER, null).getReader();
	const dec = new TextDecoder();
	const first = dec.decode((await reader.read()).value);
	const streamId = /"streamId":"([^"]+)"/.exec(first)?.[1] ?? "";
	let [text, pending] = ["", null as Promise<void> | null];
	const pump = () =>
		(pending ??= reader.read().then((r) => {
			pending = null;
			if (r.value) text += dec.decode(r.value);
		}));
	return {
		streamId,
		async waitFor(s: string) {
			const end = Date.now() + 3000;
			while (!text.includes(s)) {
				if (Date.now() >= end) throw new Error(`no "${s}" in:\n${text}`);
				await Promise.race([pump(), new Promise((r) => setTimeout(r, 80))]);
			}
		},
		async drain(ms: number) {
			const end = Date.now() + ms;
			while (Date.now() < end)
				await Promise.race([
					pump(),
					new Promise((r) => setTimeout(r, end - Date.now())),
				]);
			return text;
		},
		clear: () => {
			text = "";
		},
		cancel: () => reader.cancel(),
	};
}

const agentIn = (cwd: string, sessionId: string) =>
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

test("sessionRekey & sessionNotice target matching viewers with child isolation", async () => {
	const [from, to] = ["antigravity:pid:42", "antigravity:verified"];
	const [local, other] = await Promise.all([openStream(), openStream()]);
	try {
		hub.setSubscription(local.streamId, OWNER, { ...NONE, session: from });
		hub.setSubscription(other.streamId, OWNER, { ...NONE, session: to });
		service.events.emit("sessionRekey", { from, to });
		await local.waitFor(JSON.stringify({ from, to }));
		expect(await other.drain(30)).not.toContain("sessionRekey");
	} finally {
		await Promise.all([local.cancel(), other.cancel()]);
	}

	const parent = agentIn(dir, "child-notice");
	const child = `${parent.id}/sub:worker`;
	const qualChild = `${service.machineId}/${child}`;
	const cw = await openStream();
	hub.setSubscription(cw.streamId, OWNER, { ...NONE, session: qualChild });
	service.events.emit("sessionNotice", {
		agentId: parent.id,
		title: "Parent only",
		severity: "info",
	});
	service.events.emit("sessionNotice", {
		agentId: child,
		title: "Child notice",
		severity: "info",
	});
	await cw.waitFor("Child notice");
	const events = await cw.drain(10);
	expect(events).toContain(`"agentId":"${qualChild}"`);
	expect(events).not.toContain("Parent only");
	await cw.cancel();
});

test("tree and children topics order rows by the subscription sort", async () => {
	expect(
		SubscriptionBody.parse({ window: { group: "projects", sort: "recent" } })
			.window?.sort,
	).toBe("recent");
	const now = Date.now();
	for (const [project, at] of [
		["alpha", now - 120_000],
		["zeta", now - 1000],
	] as const) {
		const a = service.registry.upsert({
			harness: "pi",
			sessionId: `sort-${project}`,
			pid: null,
			cwd: dir,
			project,
			branch: "main",
			tags: [],
			meta: {},
			registered: false,
		});
		service.registry.recordActivity(a.id, at);
	}
	const read = async (event: string, sub: Subscription) => {
		const s = await openStream();
		hub.setSubscription(s.streamId, OWNER, sub);
		await s.waitFor(`event: ${event}\n`);
		const text = await s.drain(10);
		await s.cancel();
		const line = new RegExp(`event: ${event}\\ndata: (.*)`).exec(text)![1]!;
		const data = JSON.parse(line) as {
			sort?: string;
			items: { id: string; label: string }[];
		};
		return {
			ids: data.items.map((n) => n.id),
			sort: data.sort,
			labels: data.items.map((n) => n.label),
		};
	};
	const projects = (sort?: "recent") =>
		read("tree", { ...NONE, window: { group: "projects", sort } });
	const [plain, recent] = [await projects(), await projects("recent")];
	expect([plain.labels, plain.sort]).toEqual([["alpha", "zeta"], undefined]);
	expect([recent.labels, recent.sort]).toEqual([["zeta", "alpha"], "recent"]);

	const machine = (
		await read("tree", { ...NONE, window: { group: "machines" } })
	).ids[0]!;
	const under = (sort?: "recent") =>
		read("children", {
			...NONE,
			expanded: [machine],
			window: { group: "machines", sort },
		});
	const [kids, recentKids] = [await under(), await under("recent")];
	expect([kids.labels, kids.sort]).toEqual([["alpha", "zeta"], undefined]);
	expect([recentKids.labels, recentKids.sort]).toEqual([
		["zeta", "alpha"],
		"recent",
	]);
});

test("usage scan, git/PR refresh & worktree watch", async () => {
	const su = await openStream();
	const file = join(dir, "claude", "projects", "-work-app", "s1.jsonl");
	write(file, [claudeLine({ id: "m1", t: Date.now() - 60_000 })]);
	await service.usage.scanner.scan();
	await su.waitFor("event: usage");
	su.clear();
	appendFileSync(file, `${claudeLine({ id: "m2", t: Date.now() })}\n`);
	await service.usage.scanner.scan();
	await su.waitFor("event: usage");
	await su.cancel();

	const d = gitRepo();
	const a = agentIn(d, "live-git");
	await service.registry.refreshGit();
	await service.registry.refreshPrs();
	const s = await openStream();
	g(d, "switch", "-q", "-c", "feat");
	g(d, "update-ref", "refs/pull/7/head", "HEAD");
	await service.registry.refreshGit();
	await service.registry.refreshPrs();
	expect(service.registry.get(a.id)?.tags).toContain("pr:7");
	await s.waitFor(`"agentId":"${a.id}"`);
	hub.setSubscription(s.streamId, OWNER, { ...NONE, git: [a.id] });
	await s.waitFor("event: git");
	s.clear();
	appendFileSync(join(d, "a.txt"), "four\n");
	await s.waitFor("event: git");
	await s.cancel();
});

test("PR refresh reads a transcript only for a GitHub repository", async () => {
	const repo = gitRepo();
	const local = gitRepo();
	const missing = join(dir, "deleted");
	g(repo, "remote", "add", "origin", "git@github.com:acme/demo.git");
	const a = agentIn(repo, "with-repo");
	const b = agentIn(local, "no-remote");
	const c = agentIn(missing, "no-folder");
	c.meta.autoPr = "9";
	c.tags.push("pr:9");
	const read: string[] = [];
	const log = spyOn(driverFor(a.harness)!, "sessionLog").mockImplementation(
		(agent) => {
			read.push(agent.sessionId!);
			return '{"prRepository":"acme/demo","prNumber":12}';
		},
	);
	try {
		await service.registry.refreshPrs();
	} finally {
		log.mockRestore();
	}
	expect(read).toEqual([a.sessionId!]);
	expect(a.tags).toContain("pr:12");
	expect(b.tags).not.toContain("pr:12");
	expect(c.tags).not.toContain("pr:9");
	expect(c.repoUrl ?? null).toBeNull();
});

test.skipIf(process.platform === "win32")(
	"PR refresh runs no git for a deleted folder",
	async () => {
		const missing = join(dir, "deleted");
		agentIn(missing, "no-folder");
		const bin = join(dir, "bin");
		const calls = join(dir, "calls");
		mkdirSync(bin);
		writeFileSync(calls, "");
		writeFileSync(
			join(bin, "git"),
			`#!/bin/sh\necho "$@" >> '${calls}'\nexit 1\n`,
		);
		chmodSync(join(bin, "git"), 0o755);
		const path = process.env.PATH;
		process.env.PATH = `${bin}${delimiter}${path}`;
		try {
			await service.registry.refreshPrs();
			expect(readFileSync(calls, "utf8")).not.toContain(missing);
			agentIn(dir, "folder");
			await service.registry.refreshPrs();
			expect(readFileSync(calls, "utf8")).toContain(dir);
		} finally {
			restoreEnv("PATH", path);
		}
	},
);

test("hub.open detaches cleanly when AbortSignal aborts and HttpTransport disables requestTimeout", async () => {
	const ac = new AbortController();
	const stream = hub.open(OWNER, null, ac.signal);
	const reader = stream.getReader();
	const first = await reader.read();
	expect(first.done).toBe(false);
	expect(hub.streamCount).toBe(1);
	ac.abort();
	const after = await reader.read();
	expect(after.done).toBe(true);
	await reader.cancel().catch(() => {});

	const { StaticIdentity } = await import("../src/net/identity.ts");
	const { HttpTransport } = await import("../src/transport/http.ts");
	const http = new HttpTransport(service, {
		identity: new StaticIdentity(OWNER, "laptop"),
		owner: OWNER,
		hosts: ["127.0.0.1"],
		port: 0,
		webRoot: null,
	});
	await http.listen();
	try {
		const servers = (
			http as unknown as { servers: Array<{ requestTimeout: number }> }
		).servers;
		expect(servers.length).toBeGreaterThan(0);
		expect(servers.every((s) => s.requestTimeout === 0)).toBe(true);
	} finally {
		await http.close();
	}
});

test("a remote queue loads after the peer that owns the agent links", async () => {
	const id = "peer-1/claude:remote";
	const item = { messageId: "m_home", createdAt: 1 };
	const list = mock(async () => [item]);
	const registry = service.registry as unknown as {
		pool: unknown;
		find(id: string): unknown;
	};
	registry.pool = {
		version: () => 1,
		agents: () => [],
		queue: { list },
	};
	const find = spyOn(registry, "find").mockImplementation(() => undefined);
	const s = await openStream();
	try {
		hub.setSubscription(s.streamId, OWNER, { ...NONE, queue: [id] });
		await s.waitFor("machine_silent");
		s.clear();
		find.mockImplementation(() => ({ id, machine: "peer" }));
		service.events.emit("pool", undefined as never);
		await s.waitFor("m_home");
		expect(await s.drain(30)).not.toContain("machine_silent");
	} finally {
		await s.cancel();
		find.mockRestore();
		registry.pool = null;
	}
});
