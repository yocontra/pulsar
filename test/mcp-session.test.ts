import { expect, test } from "bun:test";
import { identFor } from "../src/harnesses/ident.ts";
import { driverFor } from "../src/harnesses/index.ts";
import { assertManagedAcpToolSession, Session } from "../src/mcp.ts";
import { agentClient, registration, withDaemon } from "./helpers.ts";

test("MCP Session enforces managed ACP identity, migrates claimed session ids, and tracks idle/closed", () =>
	withDaemon(async () => {
		const root = "11111111-1111-4111-8111-111111111111";
		const other = "22222222-2222-4222-8222-222222222222";
		expect(() =>
			assertManagedAcpToolSession(
				{ harness: "codex", sessionId: root },
				{ threadId: root },
			),
		).not.toThrow();
		expect(() =>
			assertManagedAcpToolSession(
				{ harness: "codex", sessionId: root },
				{ threadId: other },
			),
		).toThrow("did not verify");
		expect(() =>
			assertManagedAcpToolSession(
				{ harness: "codex", sessionId: root },
				undefined,
			),
		).toThrow("did not verify");
		expect(() =>
			assertManagedAcpToolSession(
				{ harness: "antigravity", sessionId: root },
				{ "antigravity.google/conversation_id": root },
			),
		).not.toThrow();
		expect(() =>
			assertManagedAcpToolSession(
				{ harness: "antigravity", sessionId: root },
				{ "antigravity.google/conversation_id": other },
			),
		).toThrow("different managed conversation");
		expect(() =>
			assertManagedAcpToolSession(
				{ harness: "opencode", sessionId: "ses_test" },
				undefined,
			),
		).toThrow("did not verify");

		const holder = await agentClient(
			registration({
				harness: "codex",
				sessionId: "thread-a",
				pid: 5150,
				role: "mcp",
			}),
		);
		const late = driverFor("codex")!.lateSession!;
		const saved = { find: late.find, adopt: late.adopt };
		late.find = async (_reg, exclude) =>
			exclude.has("thread-a") ? "thread-b" : "thread-a";
		late.adopt = async (reg, id) => {
			reg.sessionId = id;
		};
		try {
			const s = new Session(
				registration({
					harness: "codex",
					sessionId: "thread-a",
					pid: 5150,
					role: "mcp",
				}),
				() => {},
			);
			await s.ensure();
			expect(s.me?.id).toContain("thread-b");
			s.client.close();
		} finally {
			late.find = saved.find;
			late.adopt = saved.adopt;
			holder.client.close();
		}

		const s2 = new Session(
			registration({
				harness: "opencode",
				sessionId: "ses_long_wait",
				pid: null,
				role: "mcp",
			}),
			() => {},
		);
		const far = Date.now() + 3600_000;
		const waiting = s2.call("wait", { for: "message", timeoutSeconds: 1 });
		await new Promise((r) => setTimeout(r, 50));
		expect(s2.idle(far, 60_000)).toBe(false);
		await waiting;
		expect(s2.idle(far, 60_000)).toBe(true);
		s2.close();
		await expect(s2.call("whoami")).rejects.toMatchObject({ code: "closed" });
		expect(s2.client.connected).toBe(false);
	}));

test("parallel calls after a session switch wait for the new identity", async () => {
	const ident = identFor("claude")!;
	const saved = {
		currentSession: ident.currentSession,
		identify: ident.identify,
	};
	let now = "old";
	ident.currentSession = async () => now;
	ident.identify = async () => {
		await Bun.sleep(10);
		return { meta: {} };
	};
	try {
		const s = new Session(
			registration({ harness: "claude", sessionId: "old", role: "mcp" }),
			() => {},
		);
		const sent: string[] = [];
		let refuse = false;
		Object.defineProperty(s.client, "connected", { get: () => true });
		s.client.call = (async (method: string) => {
			sent.push(method);
			if (method === "hello") {
				await Bun.sleep(5);
				if (refuse) throw new Error("daemon connection closed");
				return { agent: { id: s.registration.sessionId } };
			}
			return null;
		}) as typeof s.client.call;
		await s.ensure();
		sent.length = 0;
		now = "new";
		await Promise.all([s.call("send"), s.call("inbox")]);
		expect(sent).toEqual(["hello", "send", "inbox"]);

		sent.length = 0;
		now = "third";
		refuse = true;
		await expect(s.call("send")).rejects.toThrow("closed");
		refuse = false;
		await s.call("send");
		expect(sent).toEqual(["hello", "hello", "send"]);
	} finally {
		Object.assign(ident, saved);
	}
});

test("a daemon that drops each hello gets one retry at a time", async () => {
	const s = new Session(
		registration({ harness: "claude", sessionId: "drop", role: "mcp" }),
		() => {},
	);
	let connected = false;
	let hellos = 0;
	const { closeHandlers } = s.client as unknown as {
		closeHandlers: Set<() => void>;
	};
	Object.defineProperty(s.client, "connected", { get: () => connected });
	s.client.connect = async () => {
		connected = true;
		return s.client;
	};
	const drop = () => {
		connected = false;
		for (const h of closeHandlers) h();
	};
	s.client.call = (async () => {
		hellos++;
		await Bun.sleep(1);
		drop();
		throw new Error("daemon connection closed");
	}) as typeof s.client.call;
	await expect(s.ensure()).rejects.toThrow("closed");
	const deadline = Date.now() + 5000;
	while (hellos < 3 && Date.now() < deadline) await Bun.sleep(10);
	s.close();
	// The first call, then retries after 250 ms and 500 ms more.
	expect(hellos).toBe(3);
});
