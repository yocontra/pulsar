import { afterEach, beforeEach, expect, test } from "bun:test";
import { appendFileSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { EventHub } from "../src/http/events.ts";
import type { Subscription } from "../src/http/wire.ts";
import { PulsarService } from "../src/service/index.ts";
import { Store } from "../src/store.ts";
import { cleanupReposAsync, g, gitRepo } from "./git-repo.ts";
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
