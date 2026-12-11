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
	until,
	withDaemon,
	withEnv,
} from "./helpers.ts";

const rec = (v: object) => `${JSON.stringify(v)}\n`;
const writeLog = (
	file: string,
	id: string,
	cwd: string,
	parentSession: string,
	text: string,
) => {
	mkdirSync(file.slice(0, file.lastIndexOf("/")), { recursive: true });
	writeFileSync(
		file,
		rec({ type: "title" }) +
			rec({ type: "session", id, cwd, parentSession }) +
			rec({
				type: "message",
				id: `msg-${id}`,
				timestamp: new Date().toISOString(),
				message: { role: "user", content: text },
			}),
	);
};

test("live OMP child has own socket, selector, mailbox, transcript & reply identity", () =>
	withDaemon(({ daemon, home }) =>
		withEnv({ HOME: home }, async () => {
			const sessionId = "0000dddd-1111-4222-8333-444455556666";
			const cwd = join(home, "work");
			const parentLog = join(
				home,
				".omp/agent/sessions/-work",
				`2026-11-10T10-00-00-000Z_${sessionId}.jsonl`,
			);
			const childLog = join(parentLog.slice(0, -6), "Review.jsonl");
			mkdirSync(parentLog.slice(0, -6), { recursive: true });
			writeFileSync(
				parentLog,
				rec({ type: "title" }) + rec({ type: "session", id: sessionId, cwd }),
			);
			writeLog(childLog, "child-uuid", cwd, parentLog, "FIRST REVIEW JOURNAL");

			const base = registration({
				harness: "omp",
				pid: process.pid,
				cwd,
				project: "omp-child",
				resumeKey: `omp:${sessionId}`,
				sessionFile: parentLog,
			});
			const [parent, sender, bad] = [
				await agentClient(base),
				await agentClient(registration({ name: "sender" })),
				new DaemonClient(),
			];
			let childClient: DaemonClient | undefined;
			try {
				await bad.connect(false);
				await expect(
					bad.call("hello", {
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
				).rejects.toMatchObject({ code: "not_found" });
				bad.close();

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
					wake: true,
					stop: true,
					steer: true,
					subagents: false,
				});
				await until(async () =>
					(await daemon.service.subagents.list(parent.agent.id)).items.some(
						(r) => r.id === child.agent.id && r.canStop,
					),
				);

				let parentStops = 0;
				parent.client.on("interrupt", () => parentStops++);
				child.client.on(
					"interrupt",
					(d) =>
						void child.client.call("interrupt_result", {
							requestId: (d as { requestId: string }).requestId,
							result: "interrupted",
						}),
				);
				expect(
					await daemon.service.stopAgent({ kind: "terminal" }, child.agent.id),
				).toMatchObject({ result: "interrupted", via: "extension" });
				expect(parentStops).toBe(0);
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
				expect(
					await child.client.call("reply", {
						messageId: child.pushes[0]!.message.id,
						body: "fixture reply",
					}),
				).toMatchObject({ message: { fromId: child.agent.id } });
				await until(() => sender.pushes.length === 1);

				const nextId = "0000eeee-1111-4222-8333-444455556666";
				const nextParentLog = parentLog.replace(sessionId, nextId);
				const nextChildLog = join(nextParentLog.slice(0, -6), "Review.jsonl");
				mkdirSync(nextParentLog.slice(0, -6), { recursive: true });
				writeFileSync(
					nextParentLog,
					rec({ type: "title" }) + rec({ type: "session", id: nextId, cwd }),
				);
				writeLog(
					nextChildLog,
					"other-child-uuid",
					cwd,
					nextParentLog,
					"SECOND REVIEW JOURNAL",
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
					expect(
						await daemon.service.subagents.readRow(child.agent.id),
					).toMatchObject({
						archived: true,
					});
					expect(
						(
							await daemon.service.transcripts.page(child.agent.id, null)
						)?.events.map((e) => e.text),
					).toContain("FIRST REVIEW JOURNAL");
					const curr = (
						await daemon.service.transcripts.page(nextChild.agent.id, null)
					)?.events.map((e) => e.text);
					expect(curr).toContain("SECOND REVIEW JOURNAL");
					expect(curr).not.toContain("FIRST REVIEW JOURNAL");
					expect(
						await rejectionOf(
							sender.client.call("send", {
								to: `agent:${child.agent.id}`,
								body: "no",
							}),
						),
					).toMatchObject({ code: "no_recipients" });
				} finally {
					nextChild.client.close();
				}

				child.client.close();
				await until(
					() =>
						daemon.service.subagents.cached(parent.agent.id)[0]?.messaging
							.mode === "parent",
				);
			} finally {
				childClient?.close();
				parent.client.close();
				sender.client.close();
			}
		}),
	));
