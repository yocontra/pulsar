import { describe, expect, test } from "bun:test";
import { RpcError } from "../src/rpc.ts";
import {
	type EnrollDeps,
	type EnrollEvent,
	EnrollGate,
	hostInAncestry,
} from "../src/service/enroll.ts";

function gate(over: Partial<EnrollDeps> = {}) {
	const written: { tty: string; text: string }[] = [];
	const events: EnrollEvent[] = [];
	let now = 1_000_000;
	const g = new EnrollGate({
		ttyOf: () => "/dev/ttys009",
		ownedByUser: () => true,
		processesOn: () => [4242, 4243],
		agentHost: () => null,
		writeTty: (tty, text) => written.push({ tty, text }),
		now: () => now,
		...over,
	});
	g.onEvent = (e) => events.push(e);
	return {
		g,
		written,
		events,
		tick: (ms: number) => {
			now += ms;
		},
	};
}

const codeOf = (fn: () => unknown) => {
	try {
		fn();
		return null;
	} catch (e) {
		return e instanceof RpcError ? e.code : String(e);
	}
};
const codeOfAsync = async (fn: () => Promise<unknown>) => {
	try {
		await fn();
		return null;
	} catch (e) {
		return e instanceof RpcError ? e.code : String(e);
	}
};

describe("enrollment terminal check", () => {
	test("10-char ~49-bit confirmation prints only to tty, ratelimits & invalidates old tickets", async () => {
		const { g, written, events, tick } = gate();
		const r = await g.start(4242);
		expect(Object.keys(r).sort()).toEqual(["ticket", "tty"]);
		const word = /type: (\S+)/.exec(written[0]!.text)![1]!;
		expect(word).toMatch(/^[A-HJKMNP-Z2-9]{5}-[A-HJKMNP-Z2-9]{5}$/);
		expect(31 ** 10).toBeGreaterThan(2 ** 49);
		expect(JSON.stringify(r)).not.toContain(word.slice(0, 5));
		expect(g.confirm(r.ticket, "WRONG-WRONG")).toBe(false);
		expect(codeOf(() => g.confirm(r.ticket, word))).toBe("rate_limited");
		tick(1500);
		expect(g.confirm(r.ticket, word.toLowerCase())).toBe(true);
		expect(events.map((e) => e.kind)).toEqual(["ticket", "wrong", "confirmed"]);
		expect(codeOf(() => g.confirm(r.ticket, word))).toBe("not_a_terminal");

		const g2 = gate();
		const replaced = await g2.g.start(4242);
		g2.tick(20_000);
		await g2.g.start(4242);
		expect(codeOf(() => g2.g.confirm(replaced.ticket, "x"))).toBe(
			"not_a_terminal",
		);
	});

	test("brute-force hourly cap limits issued tickets and wins=0", async () => {
		const { g, tick, events } = gate();
		let tickets = 0;
		let wins = 0;
		for (let elapsed = 0; elapsed < 3_600_000; elapsed += 1000) {
			let r: { ticket: string } | null = null;
			try {
				r = await g.start(4242);
				tickets++;
			} catch (e) {
				expect((e as RpcError).code).toBe("rate_limited");
			}
			if (r)
				for (let i = 0; i < 3; i++, tick(1000), elapsed += 1000)
					try {
						if (g.confirm(r.ticket, "AAAAA-AAAAA")) wins++;
					} catch {}
			tick(1000);
		}
		expect(wins).toBe(0);
		expect(tickets).toBeLessThanOrEqual(10);
		expect(events.filter((e) => e.kind === "ticket").length).toBe(tickets);
	});

	test("non-terminal, unowned, missing pid, agent-hosted & ancestry cycle checks", async () => {
		for (const over of [
			{ ttyOf: () => null },
			{ ownedByUser: () => false },
			{ processesOn: () => [999] },
			{ agentHost: (pid: number) => (pid === 4243 ? "Claude Code" : null) },
		] satisfies Partial<EnrollDeps>[]) {
			const { g, written, events } = gate(over);
			expect(await codeOfAsync(() => g.start(4242))).toBe("not_a_terminal");
			expect(written).toHaveLength(0);
			expect(events.map((e) => e.kind)).toEqual(["refused"]);
		}
		expect(await codeOfAsync(() => gate().g.start(1))).toBe("not_a_terminal");

		const table = new Map<
			number,
			{ pid: number; ppid: number; args: string }
		>();
		table.set(100, { pid: 100, ppid: 50, args: "claude" });
		table.set(50, { pid: 50, ppid: 1, args: "-zsh" });
		let parent = 100;
		for (let i = 0; i < 40; i++) {
			const p = 200 + i;
			table.set(p, { pid: p, ppid: parent, args: "sh -c x" });
			parent = p;
		}
		table.set(999, {
			pid: 999,
			ppid: parent,
			args: "script -q /tmp/w sleep 60",
		});
		expect(hostInAncestry(999, table)).toBe("Claude Code");
		expect(hostInAncestry(100, table)).toBe("Claude Code");
		expect(hostInAncestry(50, table)).toBeNull();
		table.set(7, { pid: 7, ppid: 8, args: "a" });
		table.set(8, { pid: 8, ppid: 7, args: "b" });
		expect(hostInAncestry(7, table)).toBeNull();
	});
});
