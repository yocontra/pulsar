import { expect, test } from "bun:test";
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
