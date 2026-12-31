import { expect, test } from "bun:test";
import { spawn } from "node:child_process";
import { mkdirSync, writeFileSync } from "node:fs";
import { delimiter, join } from "node:path";
import { fileURLToPath } from "node:url";
import { until, withTempDir, writeFakeBin } from "./helpers.ts";

const FIXTURE = `
import { createInterface } from "node:readline";
const rpc = (x) => console.log(JSON.stringify({ jsonrpc: "2.0", ...x }));
const say = (text) => rpc({ method: "session/update", params: { sessionId: "fixture", update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text } } } });
let turn;
for await (const line of createInterface({ input: process.stdin })) {
	const { id, method } = JSON.parse(line);
	if (method === "initialize") rpc({ id, result: { protocolVersion: 1, agentCapabilities: {} } });
	if (method === "session/new") rpc({ id, result: { sessionId: "fixture" } });
	if (method === "session/prompt") {
		turn = id;
		rpc({ id: "ask", method: "session/request_permission", params: { sessionId: "fixture", toolCall: { toolCallId: "t", title: "run it" }, options: [{ optionId: "y", name: "Yes", kind: "allow_once" }] } });
	}
	if (id === "ask") say("card answered ");
	if (method === "session/cancel") {
		say("turn cancelled ");
		rpc({ id: turn, result: { stopReason: "cancelled" } });
	}
}`;

test.skipIf(process.platform === "win32")(
	"/stop ends the turn while a permission card is open",
	() =>
		withTempDir("pulsar-sensitive-cli-", async (dir) => {
			mkdirSync(join(dir, "state"));
			writeFileSync(join(dir, "fixture.mjs"), FIXTURE);
			writeFakeBin(
				dir,
				"kiro-cli",
				`#!/bin/sh\nexec "${process.execPath}" "${dir}/fixture.mjs"\n`,
			);
			const src = fileURLToPath(
				new URL("../src/cli/sensitive.ts", import.meta.url),
			);
			const child = spawn(
				process.execPath,
				[
					"-e",
					`import { sensitiveCli } from ${JSON.stringify(src)}; await sensitiveCli("kiro", ${JSON.stringify(dir)}); process.exit(0);`,
				],
				{
					cwd: dir,
					env: {
						...process.env,
						HOME: dir,
						PULSAR_HOME: join(dir, "state"),
						PATH: `${dir}${delimiter}${process.env.PATH}`,
					},
					stdio: ["pipe", "pipe", "pipe"],
				},
			);
			let out = "";
			for (const s of [child.stdout, child.stderr])
				s.on("data", (c) => {
					out += String(c);
				});
			const closed = new Promise((r) => child.once("close", r));
			try {
				await until(() => out.includes("Sensitive session fixture"), 15_000);
				child.stdin.write("go\n");
				await until(() => out.includes("1 Yes"), 15_000);
				child.stdin.write("/stop\n");
				await until(() => out.includes("card answered"), 15_000);
				await until(() => out.includes("turn cancelled"), 5_000);
				child.stdin.write("/quit\n");
				expect(await closed).toBe(0);
			} finally {
				child.kill("SIGKILL");
			}
		}),
	45_000,
);
