import { describe, expect, setDefaultTimeout, test } from "bun:test";
import { existsSync } from "node:fs";
import { DaemonClient } from "../src/client.ts";
import { PROTOCOL_VERSION, type PublicAgent } from "../src/types.ts";
import { restoreEnv } from "./helpers.ts";
import {
	CLI,
	footprint,
	MB,
	type Runtime,
	Sandbox,
	sleep,
	startDaemon,
	startMcp,
} from "./mem-harness.ts";

const RUN = process.env.PULSAR_MEM_TEST === "1";
setDefaultTimeout(600_000);

function localBox() {
	const [box, prev] = [new Sandbox(), process.env.PULSAR_HOME];
	process.env.PULSAR_HOME = box.state;
	return {
		box,
		close: async () => {
			restoreEnv("PULSAR_HOME", prev);
			await box.close();
		},
	};
}

async function client(reg: Record<string, unknown>) {
	const c = new DaemonClient();
	await c.connect(false);
	const r = await c.call<{ agent?: PublicAgent }>("hello", {
		protocol: PROTOCOL_VERSION,
		version: "test",
		registration: reg,
	});
	return { client: c, agent: r.agent! };
}

describe.skipIf(!RUN || !existsSync(CLI))("MCP server & daemon memory", () => {
	for (const rt of ["node", "bun"] as Runtime[]) {
		test(`${rt}: starts small & stays flat under soak`, async () => {
			const { box, close } = localBox();
			try {
				await startDaemon(box, "node");
				const plain = await startMcp(box, rt, {
					probe: false,
					session: "plain",
				});
				await sleep(1500);
				expect(footprint(plain.child.pid as number)).toBeLessThan(30 * MB);
				plain.child.kill();

				const { child, rpc } = await startMcp(box, rt, { session: "soak" });
				const peer = await client({
					harness: "pi",
					sessionId: "peer",
					pid: null,
					cwd: box.home,
					project: "mem",
					branch: null,
					tags: [],
					role: "extension",
				});
				const id = /\(agent:([^)]+)\)/.exec(
					(await rpc.tool("inspect_agent")).content[0]!.text,
				)![1]!;
				const round = async (n: number) => {
					for (let i = 0; i < n; i++) {
						await rpc.tool("send", {
							to: `agent:${peer.agent.id}`,
							body: `p ${i}`,
						});
						await peer.client.call("send", {
							to: `agent:${id}`,
							body: `q ${i}`,
							priority: "fyi",
						});
						await rpc.tool("inbox", { limit: 100 });
						if (i % 4 === 0) await rpc.tool("list_agents");
						rpc.notifications.length = 0;
					}
				};
				await round(150);
				const warm = await box.usage(child);
				await round(1200);
				const after = await box.usage(child);
				expect(warm.heapUsed).toBeLessThan(7 * MB);
				expect(after.heapUsed - warm.heapUsed).toBeLessThan(MB);
				expect(after.footprint - warm.footprint).toBeLessThan(4 * MB);
				peer.client.close();
			} finally {
				await close();
			}
		});
	}
});
