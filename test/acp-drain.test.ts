import { expect, test } from "bun:test";
import { setTimeout as delay } from "node:timers/promises";
import { Bridge } from "../src/harnesses/acp.ts";
import { until, withTempDir } from "./helpers.ts";

/** A bridge whose first prompt has ended, but whose media is still being read. */
function settling(dir: string) {
	const bridge = new Bridge(
		{ harness: "antigravity", command: ["agy"], cwd: dir },
		`${dir}/session.json`,
	);
	const sent: string[] = [];
	const media = Promise.withResolvers<void>();
	const state = { flushing: false };
	const inside = bridge as unknown as {
		detachedTurn(): object;
		finishDetached(turn: object): void;
		selectConfig(target: string, kind: string): Promise<unknown>;
	};
	Object.assign(bridge, {
		ready: true,
		sessionId: "root",
		connection: {
			agent: {
				request: async (_: string, p: { prompt: { text: string }[] }) => {
					sent.push(p.prompt[0]!.text);
					return { stopReason: "end_turn" };
				},
			},
		},
		flushNativeToolMedia: () => {
			state.flushing = true;
			return media.promise;
		},
	});
	return { bridge, inside, sent, media, state };
}

test("the next prompt waits for output that arrived after the last turn", () =>
	withTempDir("acp-drain-", async (dir) => {
		const { bridge, inside, sent, media, state } = settling(dir);
		bridge.enqueue({ text: "one" });
		bridge.enqueue({ text: "two" });
		await until(() => state.flushing);
		const late = inside.detachedTurn();
		media.resolve();
		await delay(50);
		expect(sent).toEqual(["one"]);
		inside.finishDetached(late);
		await until(() => sent.length === 2);
		expect(sent).toEqual(["one", "two"]);
	}));

test("the next prompt waits for a mode switch", () =>
	withTempDir("acp-drain-", async (dir) => {
		const { bridge, inside, sent, media, state } = settling(dir);
		const selected = Promise.withResolvers<object>();
		Object.assign(bridge, { controls: { select: () => selected.promise } });
		Object.assign(bridge, { refreshCapabilities: () => {} });
		bridge.enqueue({ text: "one" });
		await until(() => state.flushing);
		const change = inside.selectConfig("plan", "mode");
		bridge.enqueue({ text: "two" });
		media.resolve();
		await delay(50);
		expect(sent).toEqual(["one"]);
		selected.resolve({ result: "ok" });
		await change;
		await until(() => sent.length === 2);
	}));

test("late output does not confirm a prompt that was not sent yet", () =>
	withTempDir("acp-drain-", async (dir) => {
		const { bridge } = settling(dir);
		const prepared = Promise.withResolvers<object[]>();
		const receipts: unknown[][] = [];
		const inside = bridge as unknown as {
			sessionUpdate(update: object): void;
		};
		const events: unknown[] = [];
		Object.assign(bridge, {
			preparePrompt: () => prepared.promise,
			receipt: (...args: unknown[]) => receipts.push(args.slice(0, 2)),
			record: (event: { role: string; text: string }) =>
				events.push([event.role, event.text]),
			flushNativeToolMedia: async () => {},
			connection: {
				agent: {
					request: async () => {
						throw Object.assign(new Error("refused"), { code: -32602 });
					},
				},
			},
		});
		bridge.enqueue({ text: "one", messageId: "m1" });
		inside.sessionUpdate({
			sessionUpdate: "agent_message_chunk",
			content: { type: "text", text: "late" },
		});
		prepared.resolve([]);
		await until(() => receipts.length > 0);
		expect(receipts).toEqual([["m1", false]]);
		expect(events[0]).toEqual(["assistant", "late"]);
		expect(events).not.toContainEqual(["user", "one"]);
	}));
