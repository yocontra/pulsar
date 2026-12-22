import { afterAll, expect, setDefaultTimeout, spyOn, test } from "bun:test";
import { spawnSync } from "node:child_process";
import type { Delta } from "../src/federation/local.ts";
import { createFedHarness, type FedNode } from "./fed-harness.ts";
import { until } from "./helpers.ts";

setDefaultTimeout(20_000);
const H = createFedHarness("fed-idle");
afterAll(() => H.stopAll());

const fromB = (path: string, body?: unknown) =>
	H.tailnet.request("b", "a", path, {
		method: body ? "POST" : "GET",
		headers: {
			"X-Pulsar-Fed": "1",
			"Content-Type": "application/json",
		},
		...(body ? { body: JSON.stringify(body) } : {}),
	});

async function firstEvent(res: Response) {
	const reader = res.body!.getReader();
	const decoder = new TextDecoder();
	let text = "";
	let match: RegExpExecArray | null = null;
	while (!match) {
		const { done, value } = await reader.read();
		if (done) throw new Error(`stream ended: ${text}`);
		text += decoder.decode(value, { stream: true });
		match = /event: (delta|snapshot)\ndata: (.*)\n/.exec(text);
	}
	await reader.cancel();
	return { event: match[1], data: JSON.parse(match[2]!) as Delta };
}

test("with no connected peer the feed is idle, and a peer still gets the changes", async () => {
	H.tailnet.add("a");
	const a = await H.startNode("a");
	const tick = spyOn(a.fed.feed, "tick");
	const live = spyOn(a.service.registry, "live");
	const idle = async (n: FedNode, change: () => void) => {
		await until(
			() =>
				!n.fed.feed.listening &&
				[...n.fed.state.peers.values()].every((p) => p.link !== "tailnet"),
			8000,
		);
		tick.mockClear();
		live.mockClear();
		change();
		await until(() => live.mock.calls.filter(([all]) => all).length > 5);
		expect(tick).not.toHaveBeenCalled();
	};

	// The idle feed must still notice a process that has exited.
	const pid = spawnSync(process.execPath, ["-e", ""]).pid;
	const dead = a.service.registry.upsert({
		harness: "x",
		sessionId: "dead",
		pid: process.pid,
		cwd: null,
		project: "demo",
		branch: null,
		tags: [],
		meta: {},
		registered: false,
		status: "idle",
	});
	await idle(a, () => {
		dead.pid = pid;
	});
	expect(dead.status).toBe("gone");

	const kept = H.agent(a, "kept");
	const leaves = H.agent(a, "leaves");
	const b = await H.startNode("b");
	await Promise.all([a.fed.discover(), b.fed.discover()]);
	await until(
		() =>
			b.service.registry.remoteAgents().length === 2 && a.fed.feed.listening,
		8000,
	);
	await H.stopNode(b);
	H.tailnet.setOnline("b", false);
	await a.fed.discover();

	let seq = 0;
	let joined!: ReturnType<typeof H.agent>;
	await idle(a, () => {
		seq = a.fed.feed.digest("a").seq;
		joined = H.agent(a, "joined");
		a.service.registry.delete(leaves.agent.id);
	});
	expect(a.fed.feed.digest("a").seq).toBe(seq);

	// An old `since` gets one delta with the full change, not a snapshot.
	H.tailnet.setOnline("b", true);
	const { event, data } = await firstEvent(
		await fromB(`/fed/v1/stream?since=${a.fed.feed.bootId}:${seq}`),
	);
	expect(event).toBe("delta");
	expect(data.seq).toBe(seq + 1);
	expect(data.upserts.map((u) => u.id)).toContain(joined.agent.id);
	expect(data.removes).toEqual([leaves.agent.id]);

	// The first digest from a returning peer shows changes made while idle.
	H.tailnet.setOnline("b", false);
	await a.fed.discover();
	let before = 0;
	await idle(a, () => {
		before = a.fed.feed.digest("a").seq;
		a.service.registry.delete(joined.agent.id);
	});
	H.tailnet.setOnline("b", true);
	const answer = (await (
		await fromB("/fed/v1/frames", {
			frames: [
				{
					type: "digest",
					digest: { machineId: "b", bootId: "b", seq: 0, agentCount: 0 },
				},
			],
		})
	).json()) as { results: { digest: { seq: number; agentCount: number } }[] };
	expect(answer.results[0]!.digest).toMatchObject({
		seq: before + 1,
		agentCount: 1,
	});
	kept.close();
	joined.close();
	leaves.close();
});
