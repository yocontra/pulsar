import { expect, test } from "bun:test";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { DaemonClient } from "../src/client.ts";
import { ompChildKey } from "../src/harnesses/omp-child-id.ts";
import { PROTOCOL_VERSION, type Receipt } from "../src/types.ts";
import {
	agentClient,
	registration,
	rejectionOf,
	restoreEnv,
	startDaemon,
	until,
} from "./helpers.ts";

test("a live OMP child has its own socket, selector, mailbox, and reply identity", async () => {
	const { daemon, home, cleanup } = await startDaemon();
	const originalHome = process.env.HOME;
	process.env.HOME = home;
	const sessionId = "0000dddd-1111-4222-8333-444455556666";
	const parentPid = process.pid;
	const cwd = join(home, "work");
	const parentLog = join(
		home,
		".omp",
		"agent",
		"sessions",
		"-work",
		`2026-11-10T10-00-00-000Z_${sessionId}.jsonl`,
	);
	const children = parentLog.slice(0, -".jsonl".length);
	const childLog = join(children, "Review.jsonl");
	const rec = (value: object) => `${JSON.stringify(value)}\n`;
	const connect = new DaemonClient();
	try {
		mkdirSync(children, { recursive: true });
		writeFileSync(
			parentLog,
			rec({ type: "title" }) + rec({ type: "session", id: sessionId, cwd }),
		);
		writeFileSync(
			childLog,
			rec({ type: "title" }) +
				rec({
					type: "session",
					id: "child-uuid",
					cwd,
					parentSession: parentLog,
				}) +
				rec({
					type: "message",
					id: "old-child-msg",
					timestamp: new Date().toISOString(),
					message: { role: "user", content: "FIRST REVIEW JOURNAL" },
				}),
		);
		const base = registration({
			harness: "omp",
			pid: parentPid,
			cwd,
			project: "omp-child",
			resumeKey: `omp:${sessionId}`,
			sessionFile: parentLog,
		});
		const parent = await agentClient(base);
		const sender = await agentClient(registration({ name: "sender" }));
		let childClient: DaemonClient | undefined;
		try {
			await connect.connect(false);
			expect(
				await connect.call("hello", { protocol: PROTOCOL_VERSION }),
			).toMatchObject({ ompChildMessaging: true, agent: null });
			expect(
				await rejectionOf(
					connect.call("hello", {
						protocol: PROTOCOL_VERSION,
						registration: {
							...base,
							subagent: { key: "Review", file: parentLog },
						},
					}),
				),
			).toMatchObject({ code: "not_found" });
			const stale = new DaemonClient();
			await stale.connect(false);
			expect(
				await rejectionOf(
					stale.call("hello", {
						protocol: PROTOCOL_VERSION,
						registration: {
							...base,
							subagent: {
								key: "Review",
								file: childLog,
								sessionId: "replaced-session",
							},
						},
					}),
				),
			).toMatchObject({ code: "not_found" });
			stale.close();
			const child = await agentClient({
				...base,
				capabilities: ["acks", "steer", "stop"],
				subagent: { key: "Review", file: childLog, sessionId: "child-uuid" },
			});
			childClient = child.client;
			expect(child.agent.id).toBe(
				`omp:${sessionId}/sub:${ompChildKey("child-uuid")}`,
			);
			expect(child.agent.capabilities).toMatchObject({
				inbox: true,
				commands: false,
				skills: false,
				wake: true,
				stop: true,
				steer: true,
				subagents: false,
			});
			await until(async () =>
				(await daemon.service.subagents.list(parent.agent.id)).items.some(
					(row) => row.id === child.agent.id && row.canStop,
				),
			);
			let parentStops = 0;
			parent.client.on("interrupt", () => {
				parentStops++;
			});
			child.client.on("interrupt", (data) => {
				const { requestId } = data as { requestId: string };
				void child.client.call("interrupt_result", {
					requestId,
					result: "interrupted",
				});
			});
			expect(
				await daemon.service.stopAgent({ kind: "terminal" }, child.agent.id),
			).toMatchObject({ result: "interrupted", via: "extension" });
			expect(parentStops).toBe(0);
			expect(daemon.service.registry.live().map((a) => a.id)).not.toContain(
				child.agent.id,
			);
			expect(
				await sender.client.call("list", {
					selector: "name=Review project=omp-child",
				}),
			).toMatchObject([{ id: child.agent.id }]);
			await until(
				() =>
					daemon.service.subagents.cached(parent.agent.id)[0]?.messaging
						.mode === "direct",
			);
			const send = await sender.client.call<{ receipts: Receipt[] }>("send", {
				to: "select:name=Review project=omp-child",
				body: "fixture only",
				expectReply: true,
			});
			expect(send.receipts).toMatchObject([
				{ agentId: child.agent.id, state: "sent" },
			]);
			await until(() => child.pushes.length === 1);
			await child.client.call("msg.ack", {
				messageId: child.pushes[0]!.message.id,
			});
			expect(
				daemon.store.receipt(child.pushes[0]!.message.id, child.agent.id)
					?.state,
			).toBe("acked");
			expect(parent.pushes).toHaveLength(0);
			expect(await child.client.call("whoami")).toMatchObject({
				agent: { id: child.agent.id },
			});
			expect(
				await child.client.call("reply", {
					messageId: child.pushes[0]!.message.id,
					body: "fixture reply",
				}),
			).toMatchObject({
				message: { fromId: child.agent.id },
				receipts: [{ agentId: sender.agent.id, state: "sent" }],
			});
			await until(() => sender.pushes.length === 1);
			expect(sender.pushes[0]!.message.fromId).toBe(child.agent.id);
			const nextId = "0000eeee-1111-4222-8333-444455556666";
			const nextParentLog = parentLog.replace(sessionId, nextId);
			const nextFolder = nextParentLog.slice(0, -".jsonl".length);
			const nextChildLog = join(nextFolder, "Review.jsonl");
			mkdirSync(nextFolder, { recursive: true });
			writeFileSync(
				nextParentLog,
				rec({ type: "title" }) + rec({ type: "session", id: nextId, cwd }),
			);
			writeFileSync(
				nextChildLog,
				rec({ type: "title" }) +
					rec({
						type: "session",
						id: "other-child-uuid",
						cwd,
						parentSession: nextParentLog,
					}) +
					rec({
						type: "message",
						id: "next-child-msg",
						timestamp: new Date().toISOString(),
						message: { role: "user", content: "SECOND REVIEW JOURNAL" },
					}),
			);
			await parent.client.call("resume_key", {
				key: `omp:${nextId}`,
				file: nextParentLog,
			});
			const nextChild = await agentClient({
				...base,
				capabilities: ["acks", "steer", "stop"],
				subagent: {
					key: "Review",
					file: nextChildLog,
					sessionId: "other-child-uuid",
				},
			});
			try {
				expect(nextChild.agent.id).toBe(
					`omp:${nextId}/sub:${ompChildKey("other-child-uuid")}`,
				);
				expect(nextChild.agent.name).toBe(child.agent.name);
				expect(
					await daemon.service.subagents.readRow(child.agent.id),
				).toMatchObject({ archived: true });
				const previous = await daemon.service.transcripts.page(
					child.agent.id,
					null,
				);
				const current = await daemon.service.transcripts.page(
					nextChild.agent.id,
					null,
				);
				expect(previous?.events.map((e) => e.text)).toContain(
					"FIRST REVIEW JOURNAL",
				);
				expect(current?.events.map((e) => e.text)).toContain(
					"SECOND REVIEW JOURNAL",
				);
				expect(current?.events.map((e) => e.text)).not.toContain(
					"FIRST REVIEW JOURNAL",
				);
				for (const id of [child.agent.id, `${parent.agent.id}/sub:Review`]) {
					expect(
						await rejectionOf(
							sender.client.call("send", {
								to: `agent:${id}`,
								body: "must not route",
							}),
						),
					).toMatchObject({ code: "no_recipients" });
				}
				expect(nextChild.pushes).toHaveLength(0);
				// OMP may overwrite an existing task journal within the same parent.
				// A cached discovery must not give the old URL the new child's text.
				writeFileSync(
					nextChildLog,
					rec({ type: "title" }) +
						rec({
							type: "session",
							id: "replacement-at-same-path",
							cwd,
							parentSession: nextParentLog,
						}) +
						rec({
							type: "message",
							id: "new-child-msg",
							timestamp: new Date().toISOString(),
							message: { role: "user", content: "REPLACEMENT REVIEW JOURNAL" },
						}),
				);
				const replaced = await daemon.service.transcripts
					.page(nextChild.agent.id, null)
					.catch((error: unknown) => {
						if (
							error instanceof Error &&
							"code" in error &&
							error.code === "not_found"
						)
							return null;
						throw error;
					});
				expect(replaced?.events ?? []).toHaveLength(0);

				expect(
					daemon.store.receipt(child.pushes[0]!.message.id, child.agent.id),
				).toBeDefined();
				expect(
					daemon.store.receipt(child.pushes[0]!.message.id, nextChild.agent.id),
				).toBeNull();
			} finally {
				nextChild.client.close();
			}
			child.client.close();
			await until(
				() =>
					daemon.service.subagents.cached(parent.agent.id)[0]?.messaging
						.mode === "parent",
			);
			expect(
				await rejectionOf(
					sender.client.call("send", {
						to: `agent:${child.agent.id}`,
						body: "must not reach parent",
					}),
				),
			).toMatchObject({ code: "no_recipients" });
			expect(parent.pushes).toHaveLength(0);
		} finally {
			childClient?.close();
			parent.client.close();
			sender.client.close();
		}
	} finally {
		connect.close();
		await daemon.stop();
		restoreEnv("HOME", originalHome);
		cleanup();
	}
});
