import { expect, test } from "bun:test";
import { EventEmitter } from "node:events";
import {
	bindPiChildControls,
	piChildMessaging,
	piChildToolSession,
} from "../src/extension-pi-children.ts";
import {
	agentClient,
	registration,
	rejectionOf,
	startDaemon,
	until,
} from "./helpers.ts";

test("a native pi host steers and stops only the addressed child", async () => {
	const { daemon, cleanup } = await startDaemon();
	const parent = await agentClient(
		registration({
			harness: "pi",
			sessionId: null,
			pid: process.pid,
			role: "extension",
		}),
	);
	const sender = await agentClient(
		registration({ name: "Sender", harness: "codex" }),
	);
	const bus = new EventEmitter();
	const adapter = piChildMessaging(
		{
			emit: (k, v) => {
				bus.emit(k, v);
			},
			on: (k, fn) => {
				bus.on(k, fn);
				return () => {
					bus.off(k, fn);
				};
			},
		},
		parent.client,
	);
	bus.on("subagents:rpc:ping", ({ requestId }) =>
		bus.emit(`subagents:rpc:ping:reply:${requestId}`, {
			success: true,
			data: { version: 2 },
		}),
	);
	const received: Array<[string, string]> = [];
	for (const action of ["steer", "stop"]) {
		const channel = `subagents:rpc:${action}`;
		bus.on(channel, ({ requestId, agentId }) => {
			received.push([action, agentId]);
			bus.emit(`${channel}:reply:${requestId}`, { success: true });
			if (action === "stop" && agentId === "pi-other")
				bus.emit("subagents:failed", { id: agentId, status: "stopped" });
		});
	}
	try {
		adapter.connected();
		bus.emit("subagents:started", {
			id: "pi-review",
			type: "reviewer",
			description: "Inspect a fixture",
		});
		bus.emit("subagents:started", { id: "pi-other", type: "critic" });
		const slot = Symbol.for("pi-subagents:manager");
		const manager = { getSessionId: () => "pi-session" };
		const sibling = { getSessionId: () => "pi-sibling" };
		const commands: string[] = [];
		const records = new Map([
			["pi-review", manager],
			["pi-other", sibling],
		]);
		Object.defineProperty(globalThis, slot, {
			configurable: true,
			value: {
				getRecord(key: string) {
					const sessionManager = records.get(key);
					return (
						sessionManager && {
							id: key,
							status: "running",
							session: {
								sessionManager,
								isStreaming: true,
								steer: async (line: string) => {
									commands.push(line);
								},
							},
						}
					);
				},
			},
		});
		const id = `${parent.agent.id}/sub:pi-review`;
		await until(async () =>
			(await daemon.service.subagents.list(parent.agent.id)).items.some(
				(row) =>
					row.id === id && row.messaging.mode === "direct" && row.canStop,
			),
		);
		bus.emit("subagents:usage", { id: "pi-review", model: "fixture/alpha" });
		await until(
			async () =>
				(await daemon.service.subagents.list(parent.agent.id)).items.find(
					(row) => row.id === id,
				)?.model === "fixture/alpha",
		);
		bus.emit("subagents:usage", {
			id: "pi-review",
			model: "wrong-nested",
			parentAgentId: "pi-other",
		});
		bus.emit("subagents:usage", { id: "pi-review", model: "fixture/beta" });
		await until(
			async () =>
				(await daemon.service.subagents.list(parent.agent.id)).items.find(
					(row) => row.id === id,
				)?.model === "fixture/beta",
		);
		expect(
			(await daemon.service.subagents.list(parent.agent.id)).items.find(
				(row) => row.name === "critic",
			)?.model,
		).toBeUndefined();
		expect(
			await rejectionOf(
				sender.client.call("pi.child", {
					action: "finished",
					key: "pi-review",
				}),
			),
		).toMatchObject({ code: "forbidden" });
		const controls = daemon.service.controls;
		bindPiChildControls(
			{ getCommands: () => [{ name: "skill:review", source: "skill" }] },
			{ sessionManager: manager },
		);
		await until(async () =>
			(await daemon.service.subagents.list(parent.agent.id)).items.some(
				(row) => row.id === id && row.canCommands === true,
			),
		);
		expect((await controls.commands(id)).commands.map((c) => c.name)).toEqual([
			"skill:review",
		]);
		expect(
			await rejectionOf(controls.commands(`${parent.agent.id}/sub:pi-other`)),
		).toMatchObject({ code: "not_found" });
		expect(
			(
				await controls.run(
					daemon.service.registry.connectedSubagent(id)!,
					"/skill:review exact",
				)
			).result,
		).toBe("ok");
		expect(commands).toEqual(["/skill:review exact"]);
		const source = piChildToolSession(manager);
		expect(source).toBeTruthy();
		const otherId = `${parent.agent.id}/sub:pi-other`;
		expect(piChildToolSession({ ...manager })).toBeNull();
		records.set("pi-other", manager);
		expect(piChildToolSession(manager)).toBeNull();
		records.set("pi-other", sibling);
		const privateSend = await source!.call<{
			message: { fromId: string; id: string };
		}>("send", { to: `agent:${otherId}`, body: "private", priority: "urgent" });
		expect(privateSend.message.fromId).toBe(id);
		await until(
			() =>
				daemon.store.receipt(privateSend.message.id, otherId)?.state ===
				"delivered",
		);
		const inbox = await piChildToolSession(sibling)!.call<{
			messages: Array<{ id: string }>;
		}>("history", {});
		expect(
			inbox.messages.some((row) => row.id === privateSend.message.id),
		).toBe(true);
		expect(await rejectionOf(source!.call("pi.child", {}))).toMatchObject({
			code: "forbidden",
		});
		received.length = 0;
		const receipt = await sender.client.call<{ message: { id: string } }>(
			"send",
			{ to: `agent:${id}`, body: "test direct", priority: "urgent" },
		);
		await until(
			() => daemon.store.receipt(receipt.message.id, id)?.state === "delivered",
		);
		const result = await daemon.service.interrupts.stop(
			{ kind: "terminal" },
			id,
		);
		expect(result.result).toBe("pending");
		bus.emit("subagents:failed", { id: "pi-review", status: "stopped" });
		expect((await rejectionOf(source!.call("list", {}))).message).toContain(
			"ended",
		);
		expect(received).toEqual([
			["steer", "pi-review"],
			["stop", "pi-review"],
		]);
		expect(parent.pushes).toEqual([]);
		await until(
			async () =>
				(await daemon.service.subagents.list(parent.agent.id)).items.find(
					(row) => row.id === id,
				)?.state === "done",
		);
		expect(
			(await daemon.service.subagents.list(parent.agent.id)).items.find(
				(row) => row.id === id,
			)?.model,
		).toBe("fixture/beta");
		expect(
			(await daemon.service.subagents.list(parent.agent.id)).items.find(
				(row) => row.name === "critic",
			)?.canStop,
		).toBe(true);
		expect(
			(
				await daemon.service.interrupts.stop(
					{ kind: "terminal" },
					`${parent.agent.id}/sub:pi-other`,
				)
			).result,
		).toBe("interrupted");
		parent.client.close();
		await until(
			() =>
				!daemon.service.registry.connectedSubagent(
					`${parent.agent.id}/sub:pi-other`,
				),
		);
	} finally {
		Reflect.deleteProperty(globalThis, Symbol.for("pi-subagents:manager"));
		adapter.close();
		parent.client.close();
		sender.client.close();
		await daemon.stop();
		cleanup();
	}
});
