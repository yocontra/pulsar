import { expect, test } from "bun:test";
import { KimiKapClient } from "../src/harnesses/kimi-kap-client.ts";
import { pidAlive } from "../src/processes.ts";
import { until, withTempDir, writeFakeBin } from "./helpers.ts";

// A server that ignores SIGTERM and never answers a request.
const HUNG = `#!/usr/bin/env node
process.on("SIGTERM", () => {});
const server = require("node:http").createServer(() => {});
server.listen(0, "127.0.0.1", () => {
	console.log(JSON.stringify({
		kimi_agent_protocol_version: "1.0.0",
		origin: "http://127.0.0.1:" + server.address().port,
		token: "fixture-token-0123456789",
	}));
});
`;

test.if(process.platform !== "win32")(
	"closing a hung Kimi server ends its process",
	() =>
		withTempDir("pulsar-kap-client-", async (dir) => {
			const bin = await writeFakeBin(dir, "kimi", HUNG);
			const client = await KimiKapClient.start(bin, dir, process.env);
			let done = false;
			try {
				void client.close().then(() => {
					done = true;
				});
				await until(() => done, 7000);
				expect(pidAlive(client.pid)).toBe(false);
			} finally {
				if (pidAlive(client.pid)) process.kill(client.pid, "SIGKILL");
			}
		}),
	15_000,
);
