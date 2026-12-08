import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { chmod, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { until } from "./helpers.ts";

test("a killed KAP bridge terminates its own private server", async () => {
	const directory = await mkdtemp(join(tmpdir(), "pulsar-kap-crash-"));
	const binary = join(directory, "kimi"),
		marker = join(directory, "stopped");
	await writeFile(
		binary,
		`#!${process.execPath}
const path = require("node:path");
require(path.resolve(${JSON.stringify(join(directory, "server.cjs"))}));
`,
	);
	await chmod(binary, 0o700);
	await writeFile(
		join(directory, "server.cjs"),
		`
		const {writeFileSync}=require("node:fs");
		process.once("SIGTERM",()=>{writeFileSync("stopped",String(process.pid));process.exit(0)});
		console.log(JSON.stringify({origin:"http://127.0.0.1:12345",token:"a-private-fixture-token",kimi_agent_protocol_version:"1.0.0"}));
		setInterval(()=>{},10000);
	`,
	);
	const moduleUrl = new URL(
		"../src/harnesses/kimi-kap-client.ts",
		import.meta.url,
	).href;
	const program = `import(${JSON.stringify(moduleUrl)}).then(async({KimiKapClient})=>{
		const c=await KimiKapClient.start(${JSON.stringify(binary)},process.cwd(),process.env);
		console.log(c.pid);await c.closed;
	});`;
	const bridge = spawn(process.execPath, ["-e", program], {
		cwd: directory,
		stdio: ["ignore", "pipe", "pipe"],
	});
	const closed = once(bridge, "close");
	let output = "";
	bridge.stdout.on("data", (data) => (output += data));
	try {
		await until(() => /^\d+\r?\n$/.test(output), 6000);
		const pid = Number(output);
		bridge.kill("SIGKILL");
		await closed;
		if (process.platform === "win32") {
			await until(() => {
				try {
					process.kill(pid, 0);
					return false;
				} catch {
					return true;
				}
			}, 6000);
		} else {
			await until(
				async () =>
					(await readFile(marker, "utf8").catch(() => "")) === output.trim(),
				6000,
			);
		}
		assert.ok(pid > 1);
	} finally {
		bridge.kill();
		await closed;
		await rm(directory, { recursive: true, force: true });
	}
});
