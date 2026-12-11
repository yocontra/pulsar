import { expect, test } from "bun:test";
import {
	type OmpChildContext,
	type OmpChildTool,
	ompChildMessaging,
} from "../src/extension-omp.ts";
import { ompChildKey } from "../src/harnesses/omp-child-id.ts";

const context = (key: string): OmpChildContext => ({
	agent: { kind: "sub" },
	cwd: "/work",
	sessionManager: {
		getSessionFile: () => `/sessions/parent/${key}.jsonl`,
		getSessionId: () => `session-${key}`,
	},
});

function fixture(key: string, supported = true, identified = true) {
	const calls: { method: string; params: unknown }[] = [],
		tools = new Map<string, OmpChildTool>(),
		received: { content: string; deliverAs: string }[] = [];
	const events = new Map<string, (data: unknown) => void>(),
		closed = new Set<() => void>();
	const agent = {
		id: identified
			? `omp:root/sub:${ompChildKey(`session-${key}`)}`
			: "omp:pid:42",
		name: key,
		sessionId: `session-${key}`,
		harness: "omp",
		tags: [],
	};
	let failDelivery = false;
	const client = {
		connected: false,
		async connect() {
			this.connected = true;
			return this;
		},
		async call<T>(method: string, params?: unknown): Promise<T> {
			calls.push({ method, params });
			if (method === "hello")
				return (
					(params as { registration?: unknown }).registration
						? { agent }
						: { ompChildMessaging: supported }
				) as T;
			if (method === "whoami" || method === "set_identity")
				return { agent, unread: 0 } as T;
			if (method === "list") return [] as T;
			if (method === "inbox") return { messages: [], held: 0 } as T;
			if (method === "wait") return { event: "timeout" } as T;
			return { message: { id: `m_${key}` }, receipts: [] } as T;
		},
		on: (event: string, fn: (data: unknown) => void) => events.set(event, fn),
		onClose: (fn: () => void) => closed.add(fn),
		close() {
			this.connected = false;
			for (const fn of closed) fn();
		},
	};
	const type = {
		Object: (p: unknown) => p,
		String: () => ({ type: "string" }),
		Integer: () => ({ type: "integer" }),
		Boolean: () => ({ type: "boolean" }),
		Literal: (v: unknown) => v,
		Union: (v: unknown) => v,
		Optional: (v: unknown) => v,
		Array: (i: unknown) => [i],
	};
	const child = ompChildMessaging(
		{
			typebox: { Type: type as never },
			registerTool: (t) => tools.set(t.name, t),
			getAllTools: () => [{ name: "alias", mcpServerName: "pulsar" }],
			async sendMessage(message, options) {
				if (failDelivery) throw new Error("child is closing");
				received.push({
					content: message.content,
					deliverAs: options.deliverAs,
				});
			},
		},
		client,
	);
	return {
		child,
		calls,
		tools,
		received,
		interrupt: (requestId: string) => events.get("interrupt")?.({ requestId }),
		mode: (requestId: string) =>
			events.get("control")?.({ requestId, kind: "mode.set", mode: "plan" }),
		failDelivery: () => {
			failDelivery = true;
		},
		push: (id: string) =>
			events.get("push")?.({
				message: { id, from: { name: "operator" }, priority: "urgent" },
				text: `frame ${id}`,
			}),
	};
}

test("Stop and mode controls respect bound OMP child & reject stale/reused contexts", async () => {
	const f = fixture("A");
	let aborted = 0,
		idle = false,
		immediate = false;
	const child = {
		...context("A"),
		isIdle: () => idle,
		abort: () => {
			aborted++;
			if (immediate) idle = true;
		},
	};
	try {
		await f.child.start(child);
		f.interrupt("busy");
		expect(f.calls.at(-1)).toMatchObject({
			method: "interrupt_result",
			params: { requestId: "busy", result: "pending" },
		});
		immediate = true;
		f.interrupt("immediate");
		expect(f.calls.at(-1)).toMatchObject({
			params: { requestId: "immediate", result: "interrupted" },
		});
		f.interrupt("idle");
		expect(f.calls.at(-1)).toMatchObject({ params: { result: "not-running" } });
		f.child.observe({ ...child, ...context("B"), isIdle: () => false });
		f.interrupt("wrong-session");
		expect(f.calls.at(-1)).toMatchObject({ params: { result: "unsupported" } });
		const replacement = context("A");
		replacement.sessionManager!.getSessionId = () => "new-child-at-same-file";
		f.child.observe({ ...child, ...replacement });
		f.interrupt("reused-path");
		expect(f.calls.at(-1)).toMatchObject({ params: { result: "unsupported" } });
		f.push("reused-path");
		expect([f.received.length, f.calls.at(-1)?.method, aborted]).toEqual([
			0,
			"nack",
			2,
		]);
	} finally {
		f.child.stop();
	}

	const fm = fixture("A");
	let entered = 0;
	const mChild = {
		...context("A"),
		sessionModes: {
			getState: () => ({ plan: entered > 0 }),
			set: () => {
				entered++;
				return { ok: true };
			},
		},
	};
	try {
		await fm.child.start(mChild);
		fm.mode("enter");
		await new Promise<void>((r) => setImmediate(r));
		expect(fm.calls.at(-1)).toMatchObject({
			method: "control_result",
			params: { requestId: "enter", result: "ok", mode: "plan" },
		});
		fm.child.observe({ ...mChild, ...context("B") });
		fm.mode("stale");
		await new Promise<void>((r) => setImmediate(r));
		expect([fm.calls.at(-1), entered]).toMatchObject([
			{
				method: "control_result",
				params: { requestId: "stale", result: "unsupported" },
			},
			1,
		]);
	} finally {
		fm.child.stop();
	}
});

test("OMP children isolate identities/delivery/tools, block parent MCP & reject unverified daemons", async () => {
	const [a, b] = [fixture("A"), fixture("B")];
	try {
		await Promise.all([
			a.child.start(context("A")),
			b.child.start(context("B")),
		]);
		for (const [key, f] of [
			["A", a],
			["B", b],
		] as const)
			expect(f.calls[1]).toMatchObject({
				method: "hello",
				params: {
					registration: {
						harness: "omp",
						subagent: {
							key,
							file: `/sessions/parent/${key}.jsonl`,
							sessionId: `session-${key}`,
						},
					},
				},
			});

		a.push("m_first");
		await new Promise<void>((r) => queueMicrotask(r));
		expect([a.received, b.received, a.calls.at(-1)]).toEqual([
			[{ content: "frame m_first", deliverAs: "steer" }],
			[],
			{ method: "ack", params: { messageId: "m_first", via: "extension" } },
		]);
		b.failDelivery();
		b.push("m_second");
		await new Promise<void>((r) => queueMicrotask(r));
		expect(b.calls.at(-1)).toEqual({
			method: "nack",
			params: { messageId: "m_second", reason: "child is closing" },
		});

		await a.tools
			.get("pulsar_respond")!
			.execute(
				"call",
				{ message_id: "m_first", text: "answer" },
				undefined,
				undefined,
				context("A"),
			);
		expect(a.calls.find((c) => c.method === "reply")).toEqual({
			method: "reply",
			params: { messageId: "m_first", body: "answer", priority: undefined },
		});
		const priorCount = a.calls.length;
		await a.tools
			.get("pulsar_respond")!
			.execute(
				"call",
				{ message_id: "m_second", text: "wrong session" },
				undefined,
				undefined,
				context("B"),
			);
		expect(a.calls).toHaveLength(priorCount);

		await b.tools
			.get("pulsar_send")!
			.execute(
				"call",
				{ to: "agent:codex", body: "hello" },
				undefined,
				undefined,
				context("B"),
			);
		expect(b.calls.find((c) => c.method === "send")).toMatchObject({
			method: "send",
			params: { to: "agent:codex", body: "hello" },
		});
		for (const [tool, input, method] of [
			["list_agents", { selector: "select:project=pulsar" }, "list"],
			["inbox", { limit: 3 }, "inbox"],
			["wait", { timeout_seconds: 1 }, "wait"],
			["set_identity", { activity: "Testing" }, "set_identity"],
		] as const) {
			expect(
				(
					await a.tools
						.get(`pulsar_${tool}`)!
						.execute("call", input, undefined, undefined, context("A"))
				).isError,
			).toBeUndefined();
			expect([
				a.calls.some((c) => c.method === method),
				b.calls.some((c) => c.method === method),
			]).toEqual([true, false]);
		}

		for (const toolName of ["mcp__pulsar_send", "alias"]) {
			expect(a.child.blockParentMcp({ toolName }, context("A"))).toMatchObject({
				block: true,
			});
			expect(
				a.child.blockParentMcp({ toolName }, { agent: { kind: "main" } }),
			).toBeUndefined();
			expect(
				a.child.blockParentMcp({ toolName }, { agent: { kind: "main" } }, true),
			).toMatchObject({ block: true });
		}
		expect(
			a.child.blockParentMcp({ toolName: "pulsar_send" }, context("A")),
		).toBeUndefined();
		expect(
			a.child.blockParentMcp(
				{ toolName: "read", input: { path: "mcp://pulsar://inbox" } },
				context("A"),
			),
		).toMatchObject({ block: true });
	} finally {
		a.child.stop();
		b.child.stop();
	}

	for (const [supported, identified, expectedCalls] of [
		[false, false, 1],
		[true, false, 2],
	] as const) {
		const f = fixture("A", supported, identified);
		try {
			await f.child.start(context("A"));
			f.push("m_wrong");
			await f.tools
				.get("pulsar_send")!
				.execute(
					"call",
					{ to: "agent:someone", body: "test" },
					undefined,
					undefined,
					context("A"),
				);
			expect([f.calls.length, f.received]).toEqual([expectedCalls, []]);
		} finally {
			f.child.stop();
		}
	}
});
