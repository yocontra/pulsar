import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { agentClient, registration, startDaemon } from "./helpers.ts";

let env: Awaited<ReturnType<typeof startDaemon>>;

beforeAll(async () => {
	env = await startDaemon();
});

afterAll(async () => {
	await env.daemon.stop();
	env.cleanup();
});

describe("inter-agent send latency", () => {
	test("10-message local burst stays fast with prepared statements and WAL normal sync", async () => {
		const a = await agentClient(registration({ sessionId: "perf-a" }));
		const b = await agentClient(registration({ sessionId: "perf-b" }));
		try {
			await a.client.call("send", { to: `agent:${b.agent.id}`, body: "warm" });
			const t0 = performance.now();
			for (let i = 0; i < 10; i++) {
				await a.client.call("send", {
					to: `agent:${b.agent.id}`,
					body: `burst-${i}`,
				});
			}
			const totalMs = performance.now() - t0;
			expect(totalMs).toBeLessThan(250);
		} finally {
			a.client.close();
			b.client.close();
		}
	});
});
