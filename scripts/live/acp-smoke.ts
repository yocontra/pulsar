import { spawn } from "node:child_process";
import { once } from "node:events";
import { mkdir, mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { ACP_PROVIDERS } from "../../src/harness-catalog/acp-catalog.ts";
import { until } from "../../test/helpers.ts";

const [id, flag, extra] = process.argv.slice(2);
const provider = ACP_PROVIDERS.find((p) => p.id === id);
if (!provider || (flag && flag !== "--session-only") || extra)
	throw Error(
		"Usage: bun scripts/live/acp-smoke.ts <provider> [--session-only]",
	);
if (!Bun.which(provider.binary))
	throw Error(`Install ${provider.binary} to check ${provider.label}.`);
const root = await mkdtemp(join(tmpdir(), "p-acp-"));
const cwd = join(root, "workspace");
try {
	Object.assign(process.env, {
		PULSAR_HOME: join(root, "state"),
		PULSAR_NO_SCAN: "1",
		PULSAR_NO_SEARCH: "1",
		PULSAR_NO_MESH: "1",
	});
	await mkdir(cwd);
	await mkdir(process.env.PULSAR_HOME!);
	const { resumeHost } = await import("./resume-host.ts");
	const host = await resumeHost(root);
	const { service } = host;
	const child = spawn(
		process.execPath,
		[join(import.meta.dir, "../../src/cli.ts"), "acp", provider.id],
		{ cwd, stdio: ["pipe", "ignore", "inherit"] },
	);
	const closed = once(child, "exit");
	try {
		const find = () =>
			service.registry
				.live()
				.find(
					(a) => a.harness === id && a.meta.acp === "1" && a.status === "idle",
				);
		const check = async (test: () => boolean | Promise<boolean>) =>
			until(
				() => {
					if (child.exitCode !== null || child.signalCode !== null)
						throw Error(`${id} exited before the check finished`);
					return test();
				},
				60000,
				200,
			);
		await check(() => !!find());
		const agent = find()!;
		const modes = await service.controls.modes(agent.id);
		console.log(
			id,
			JSON.stringify({
				mode: modes.current,
				options: modes.modes,
				policy: modes.permissionPolicy,
				nativeYolo: modes.nativeYolo,
				canYolo: !!modes.canYolo,
			}),
		);
		if (!flag) {
			const marker = crypto.randomUUID();
			await service.app.send(
				{
					kind: "human",
					login: "operator@example.test",
					node: "localhost",
					verified: true,
				},
				{
					ids: [agent.id],
					body: `Reply with only ${marker}. Do not use tools.`,
				},
			);
			await check(async () =>
				(await service.transcripts.page(agent.id)).events.some(
					(e) => e.role === "assistant" && e.text.includes(marker),
				),
			);
			console.log(id, "reply verified");
			if (id === "kiro" && process.env.PULSAR_TEST_STEER === "1") {
				await check(() => !!find());
				const user = {
					kind: "human",
					login: "operator@example.test",
					node: "localhost",
					verified: true,
				} as const;
				await service.app.send(user, {
					ids: [agent.id],
					body: "Count from one to one hundred. No tools.",
				});
				await check(() => agent.status === "busy");
				const sent = await service.app.send(user, {
					ids: [agent.id],
					body: "Instead reply only kiwi.",
					priority: "urgent",
				});
				if (!("message" in sent)) throw Error("No urgent message");
				await check(() => {
					const receipt = service.store.receipt(sent.message.id, agent.id);
					if (
						receipt &&
						["delivered", "nacked", "failed"].includes(receipt.state)
					) {
						if (receipt.via !== "acp-steer" || receipt.state !== "delivered")
							throw Error(
								`Unexpected delivery ${receipt.state} ${receipt.via}`,
							);
						return true;
					}
					return false;
				});
				console.log("Kiro steering confirmed");
			}
			if (id === "kiro" && process.env.PULSAR_TEST_PROTECT === "1") {
				await check(() => !!find());
				const view = await host.post<{ id: string; lines: { text: string }[] }>(
					"/sensitive",
					{ action: "protect", id: agent.id, revision: 0 },
				);
				if (
					service.registry.get(agent.id) ||
					!view.lines.some((line) => line.text.includes(marker))
				)
					throw Error("Failed to isolate and replay");
				await host.post("/sensitive", { action: "close", id: view.id });
				console.log("conversion and replay verified");
			}
		}
	} finally {
		if (child.exitCode === null && child.signalCode === null) child.kill();
		const timeout = setTimeout(() => child.kill("SIGKILL"), 5000);
		try {
			await closed;
		} finally {
			clearTimeout(timeout);
			await host.close();
		}
	}
} finally {
	await rm(root, { recursive: true, force: true });
}
