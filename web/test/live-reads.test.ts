import "./window-shim.ts";
import { afterEach, expect, test } from "bun:test";
import { focusManager, QueryClient } from "@tanstack/react-query";
import type {
	AgentRow,
	ServerEvent,
	Subscription,
	TreeNode,
} from "../src/api/types.ts";
import { keys } from "../src/data/keys.ts";
import { LiveSync } from "../src/data/live.ts";
import { observeLive } from "../src/data/observe.ts";
import type { ListData } from "../src/data/patch.ts";

const tick = (ms = 0) => new Promise((r) => setTimeout(r, ms));
const row = (title: string) =>
	({ id: "a", conversationTitle: title }) as unknown as AgentRow;
let stop = () => {};
afterEach(() => {
	stop();
	focusManager.setFocused(undefined);
});

/** Reads and subscriptions wait until the test answers them. */
async function rig() {
	focusManager.setFocused(true);
	const client = new QueryClient({
		defaultOptions: { queries: { retry: false } },
	});
	client.mount();
	let emit: (e: ServerEvent) => void = () => {};
	const posts: { sub: Subscription; ack: () => void }[] = [];
	const live = new LiveSync({
		client,
		debounceMs: 0,
		frame: (fn) => fn(),
		transport: (h) => {
			emit = h.onEvent;
			h.onState("open");
			return { close: () => {} };
		},
		subscribe: (_, sub) =>
			new Promise((ok) => posts.push({ sub, ack: () => ok(true) })),
	});
	const offs: (() => void)[] = [];
	stop = () => {
		for (const off of offs) off();
		live.dispose();
		client.unmount();
		client.clear();
	};
	live.start();
	emit({ type: "ready", data: { streamId: "s", bootId: "b", resumed: false } });
	posts.shift()!.ack();
	await tick(2);
	return {
		live,
		posts,
		emit: (e: ServerEvent) => emit(e),
		data: <T>(key: readonly unknown[]) => client.getQueryData<T>(key),
		refetch: (queryKey: readonly unknown[]) =>
			void client.invalidateQueries({ queryKey }),
		/** Mounts a query without polling, so nothing hides a lost event. */
		open<T>(queryKey: readonly unknown[]) {
			const reads: ((v: T) => void)[] = [];
			const queryFn = () => new Promise<T>((ok) => reads.push(ok));
			offs.push(
				observeLive(client, live, { queryKey, queryFn, poll: false }).stop,
			);
			return reads;
		},
	};
}
const title = (r: Awaited<ReturnType<typeof rig>>) =>
	r.data<AgentRow>(keys.agent("a"))?.conversationTitle;
const agentEvent = (text: string): ServerEvent => ({
	type: "agent",
	data: { id: "a", agent: row(text), full: true },
});

test("a first read that is older than the subscription does not hide the new row", async () => {
	const r = await rig();
	const reads = r.open<AgentRow>(keys.agent("a"));
	await tick(2);
	// The daemon read "old" for the page, then the row changed, then the
	// subscription brought the whole row.
	r.emit(agentEvent("new"));
	r.posts.shift()!.ack();
	reads[0]!(row("old"));
	await tick(5);
	expect(title(r)).toBe("new");
	expect(reads).toHaveLength(1);
});

test("a repeated read that is older than an event does not replace the new row", async () => {
	const r = await rig();
	const reads = r.open<AgentRow>(keys.agent("a"));
	reads[0]!(row("first"));
	await tick(2);
	r.posts.shift()!.ack();
	r.refetch(keys.agent("a"));
	await tick(2);
	r.emit(agentEvent("new"));
	reads[1]!(row("first"));
	await tick(5);
	expect(title(r)).toBe("new");
});

test("a row that changed between its read and the acknowledgement needs no second read", async () => {
	const r = await rig();
	const reads = r.open<AgentRow>(keys.agent("a"));
	reads[0]!(row("old"));
	await tick(2);
	// The daemon sends the whole row for a new topic, then acknowledges.
	r.emit(agentEvent("new"));
	r.posts.shift()!.ack();
	await tick(5);
	expect(title(r)).toBe("new");
	expect(reads).toHaveLength(1);
});

test("list events during the first read apply to the page that it brings", async () => {
	const r = await rig();
	const key = keys.tree("machines", "", "needs");
	const node = (id: string, label: string) =>
		({ id, label }) as unknown as TreeNode;
	const reads = r.open<ListData<TreeNode>>(key);
	await tick(2);
	r.emit({
		type: "tree",
		data: {
			group: "machines",
			filter: "",
			sort: "needs",
			full: false,
			items: [node("1", "new")],
			removed: ["2"],
			order: ["1"],
			total: 1,
		},
	});
	reads[0]!({
		items: [node("1", "old"), node("2", "gone")],
		nextCursor: null,
		total: 2,
	});
	await tick(5);
	expect(r.data<ListData<TreeNode>>(key)?.items).toEqual([node("1", "new")]);
	// The next read is newer than the event.
	r.refetch(key);
	await tick(2);
	reads[1]!({ items: [node("1", "newer")], nextCursor: null, total: 1 });
	await tick(5);
	expect(r.data<ListData<TreeNode>>(key)?.items).toEqual([node("1", "newer")]);
});

test("the Git status, which has no first event, is read again once when it becomes live", async () => {
	const r = await rig();
	const key = ["git", "status", "a"];
	const reads = r.open<{ dirty: number }>(key);
	reads[0]!({ dirty: 0 });
	await tick(2);
	r.posts.shift()!.ack();
	await tick(5);
	expect(reads).toHaveLength(2);
	reads[1]!({ dirty: 1 });
	await tick(2);
	expect(r.data<{ dirty: number }>(key)).toEqual({ dirty: 1 });

	r.open<number>(keys.queue("a"))[0]!(0);
	await tick(2);
	r.posts.shift()!.ack();
	await tick(5);
	expect(reads).toHaveLength(2);
});

test("a Git change during the first status read causes one more read", async () => {
	const r = await rig();
	const key = ["git", "status", "a"];
	const reads = r.open<{ dirty: number }>(key);
	await tick(2);
	r.posts.shift()!.ack();
	await tick(2);
	r.emit({ type: "git", data: { agentId: "a" } });
	reads[0]!({ dirty: 0 });
	await tick(5);
	expect(reads).toHaveLength(2);
	reads[1]!({ dirty: 1 });
	await tick(2);
	expect(r.data<{ dirty: number }>(key)).toEqual({ dirty: 1 });
	expect(reads).toHaveLength(2);
});
