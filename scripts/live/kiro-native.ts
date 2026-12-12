import { spawn } from "node:child_process";
import { once } from "node:events";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";

const dir = await mkdtemp(join(tmpdir(), "p-kiro-"));
try {
	const cli = resolve(import.meta.dir, "../../dist/cli.js");
	const settings = join(dir, ".kiro/settings");
	await mkdir(settings, { recursive: true });
	const home = join(dir, "state");
	await mkdir(home);
	Object.assign(process.env, {
		PULSAR_HOME: home,
		PULSAR_NO_SCAN: "1",
		PULSAR_NO_MESH: "1",
	});
	const { resumeHost } = await import("./resume-host.ts");
	const host = await resumeHost(dir);
	try {
		await writeFile(
			join(settings, "mcp.json"),
			JSON.stringify({
				mcpServers: {
					pulsar: {
						command: "node",
						args: [cli, "mcp"],
						env: { PULSAR_HOME: home, PULSAR_HARNESS: "kiro" },
					},
				},
			}),
		);
		const marker = `test-${crypto.randomUUID().slice(0, 8)}`;
		let registered = false;
		const off = host.service.events.on("agent", ({ agent }) => {
			if (agent.harness === "kiro" && agent.activity === marker)
				registered = true;
		});
		const child = spawn(
			"kiro-cli",
			[
				"chat",
				"--agent-engine=v3",
				"--no-interactive",
				"--trust-workspace",
				"--require-mcp-startup",
				"--trust-tools=@pulsar/set_identity",
				`Call the pulsar set_identity tool with activity set to exactly "${marker}". Use no other tools. Then reply done.`,
			],
			{ cwd: dir, stdio: "ignore", timeout: 90000 },
		);
		const [status] = await once(child, "exit");
		off();
		if (status !== 0 || !registered)
			throw Error(`Kiro MCP registration failed (exit ${status})`);
		console.log("Native Kiro MCP identity verified");
	} finally {
		await host.close();
	}
} finally {
	await rm(dir, { recursive: true, force: true });
}
