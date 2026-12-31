import { expect, test } from "bun:test";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
	bindPiAcpHost,
	PiAcpSteering,
} from "../src/harnesses/acp-pi-steering.ts";
import {
	type AcpSteerHost,
	type AcpSteerTurn,
	steerPi,
} from "../src/harnesses/acp-steering.ts";

test("managed pi steers only its active session and confirms the exact native message", async () => {
	const dir = await mkdtemp(join(tmpdir(), "pulsar-pi-steer-"));
	const path = join(dir, "pi");
	const bridge = new PiAcpSteering(path);
	const signal = new AbortController();
	let idle = true;
	const ctx = {
		isIdle: () => idle,
		signal: signal.signal,
		sessionManager: { getSessionId: () => "native-owned" },
	};
	const other = {
		...ctx,
		sessionManager: { getSessionId: () => "other" },
	};
	const handlers = new Map<
		string,
		(event: unknown, context?: typeof ctx) => unknown
	>();
	let sent = Promise.withResolvers<{ customType: string; content: string }>();
	const host = {
		on(
			event: string,
			handler: (event: unknown, context?: typeof ctx) => unknown,
		) {
			handlers.set(event, handler);
		},
		sendMessage(
			message: { customType: string; content: string },
			options: unknown,
		) {
			expect(options).toEqual({ deliverAs: "steer", triggerTurn: true });
			sent.resolve(message);
		},
	};
	const ready = Promise.withResolvers<void>();
	bridge.onChange = () => {
		if (bridge.ready) ready.resolve();
	};
	try {
		await bridge.listen();
		await bridge.own(process.ppid);
		bridge.bind("native-owned");
		expect(await bindPiAcpHost(host, path, ctx)).toBe(true);
		await ready.promise;
		expect(await bridge.steer("no active run", () => {})).toBe("idle");
		idle = false;
		handlers.get("agent_start")?.({}, other);
		expect(await bridge.steer("not the other run", () => {})).toBe("idle");
		handlers.get("agent_start")?.({}, ctx);
		const delivered = bridge.steer("urgent", () => {});
		const message = { role: "custom", ...(await sent.promise) };
		handlers.get("message_start")?.({ message }, other);
		handlers.get("message_start")?.(
			{ message: { ...message, content: "else" } },
			ctx,
		);
		handlers.get("message_start")?.({ message }, ctx);
		expect(await delivered).toBe("injected");
		sent = Promise.withResolvers<{ customType: string; content: string }>();
		const eventual = Promise.withResolvers<string>();
		const retained = bridge.steer("owned by Pi", eventual.resolve);
		const heldMessage = { role: "custom", ...(await sent.promise) };
		handlers.get("agent_end")?.({}, ctx);
		expect(await retained).toBe("retained");
		expect(bridge.canSubmit).toBe(false);
		handlers.get("agent_start")?.({}, ctx);
		handlers.get("message_start")?.({ message: heldMessage }, ctx);
		expect(await eventual.promise).toBe("injected");
		signal.abort();
		expect(await bridge.steer("settled", () => {})).toBe("idle");
	} finally {
		bridge.close();
		await rm(dir, { recursive: true, force: true });
	}
});

test("a message that pi refused after the turn ended goes to the next turn", async () => {
	for (const stopping of [false, true]) {
		const prompt = { text: "urgent", messageId: "m1", urgent: true };
		const receipts: unknown[][] = [];
		let drained = 0;
		const host = {
			stopping: false,
			queue: [prompt, { text: "later" }],
			received: new Set(["m1"]),
			daemon: { call: async () => ({ ok: true }) },
			receipt: (...args: unknown[]) => receipts.push(args),
			saveReceipt: (...args: unknown[]) => receipts.push(args),
			recordSteeredPrompt: () => {},
			drainQueue: () => drained++,
		};
		const turn = { prompt: { text: "first" }, providerPromptInFlight: true };
		Object.assign(host, { turn });
		let late: (outcome: "idle") => void = () => {};
		await steerPi(
			host as unknown as AcpSteerHost,
			0,
			turn as unknown as AcpSteerTurn,
			{
				canSubmit: true,
				steer: async (_: string, after: typeof late) => {
					late = after;
					return "retained";
				},
			} as unknown as PiAcpSteering,
		);
		expect(host.queue).toEqual([{ text: "later" }]);
		host.stopping = stopping;
		late("idle");
		expect(drained).toBe(1);
		if (stopping) {
			expect(receipts).toEqual([
				["m1", false, "ACP session closed before delivery"],
			]);
			expect([...host.received]).toEqual([]);
		} else {
			expect(receipts).toEqual([]);
			expect(host.queue.map((p) => p.text)).toEqual(["urgent", "later"]);
			expect(host.queue[0]).toMatchObject({ urgent: undefined });
			expect([...host.received]).toEqual(["m1"]);
		}
	}
});
