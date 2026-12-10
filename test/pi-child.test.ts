import { describe, expect, test } from "bun:test";
import { createHash } from "node:crypto";
import { EventEmitter } from "node:events";
import { appendFile, mkdir, open, rename, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { Daemon } from "../src/daemon.ts";
import {
	bindPiChildControls,
	piChildMessaging,
	piChildToolSession,
} from "../src/extension-pi-children.ts";
import { cleanSubagentList } from "../src/federation/subagents.ts";
import { PiJournalIndex } from "../src/harnesses/pi-child-journal.ts";
import { socketPathFor } from "../src/paths.ts";
import { forParentBody } from "../src/service/subagents.ts";
import {
	agentClient,
	registration,
	rejectionOf,
	startDaemon,
	until,
	withDaemon,
	withEnv,
} from "./helpers.ts";
import { jsonl, piEntry, piSession } from "./transcript-builders.ts";

const rec = (value: unknown) => `${JSON.stringify(value)}\n`;
const subRecord = (
	id: string,
	sessionFile: string,
	completedAt = Date.now(),
	result?: string,
) => ({
	type: "custom",
	customType: "subagents:record",
	data: {
		id,
		type: result !== undefined ? "same name" : "reviewer",
		...(result !== undefined ? { result } : {}),
		sessionFile,
		status: "completed",
		startedAt: completedAt - 1000,
		completedAt,
	},
});

function setupPiBus(client: Awaited<ReturnType<typeof agentClient>>["client"]) {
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
		client,
	);
	bus.on("subagents:rpc:ping", ({ requestId }) =>
		bus.emit(`subagents:rpc:ping:reply:${requestId}`, {
			success: true,
			data: { version: 2 },
		}),
	);
	return { bus, adapter };
}

describe("pi child subagents", () => {
	test("a finished pi child resumes only by explicit delivery to its verified parent", () =>
		withDaemon(async ({ daemon, home }) => {
			await withEnv({ PI_CODING_AGENT_DIR: home }, async () => {
				const rootId = crypto.randomUUID();
				const children = ["12345678-1234-412", "12345678-1234-413"].map(
					(key) => ({ key, id: crypto.randomUUID() }),
				);
				const folder = join(home, "sessions", "--example--");
				await mkdir(folder, { recursive: true });
				const path = (id: string) => join(folder, `native_${id}.jsonl`);
				await writeFile(
					path(rootId),
					jsonl(
						piSession(rootId, { cwd: home }),
						...children.map((c) => subRecord(c.key, path(c.id))),
					),
				);
				for (const c of children)
					await writeFile(
						path(c.id),
						jsonl(piSession(c.id, { cwd: home, parentSession: path(rootId) })),
					);
				const parent = await agentClient(
					registration({
						harness: "pi",
						pid: process.pid,
						sessionId: null,
						resumeKey: `pi:${rootId}`,
						sessionFile: path(rootId),
						role: "extension",
					}),
				);
				try {
					const user = { kind: "human", login: "op", node: "test" } as const;
					const chosen = children[1]!;
					const list = await daemon.service.subagents.list(parent.agent.id);
					const child = list.items.find((row) => row.id.endsWith(chosen.key))!;
					expect(child.piResumeSessionId).toBe(chosen.id);
					expect(child.canForwardAttachments).toBe(true);
					const savedScope =
						await daemon.service.subagents.attachmentForwardScope(
							parent.agent.id,
							child.id,
							chosen.id,
						);
					expect(savedScope).toBeTruthy();
					const body = 'Read this exactly:\n"resume":"sibling"';
					const message = { ids: [child.id], body };
					await expect(
						daemon.service.app.send(user, message),
					).rejects.toMatchObject({ code: "subagent_unreachable" });
					const send = () =>
						daemon.service.app.send(user, {
							...message,
							viaParent: true,
							clientId: "resume-pi-spec",
						});
					const [sent, retry] = await Promise.all([send(), send()]);
					if (sent.dryRun || retry.dryRun) throw Error("Expected delivery");
					expect(sent.message.id).toBe(retry.message.id);
					expect(sent.message.body).toContain(chosen.id);
					expect(JSON.parse(sent.message.body.split("\n\n")[1]!)).toMatchObject(
						{ resume: chosen.key, prompt: body },
					);
					expect(sent.receipts.map((r) => r.agentId)).toEqual([
						parent.agent.id,
					]);
					const peer = cleanSubagentList(
						list,
						"remote",
						parent.agent.id,
					).items.find((i) => i.id.endsWith(chosen.key))!;
					expect(forParentBody(peer, body)).toBe(sent.message.body);
					expect(
						forParentBody({ ...peer, piResumeSessionId: "malformed" }, body),
					).not.toContain("native Agent tool");
					const rebound = crypto.randomUUID();
					await writeFile(
						path(rebound),
						jsonl(
							piSession(rebound, { cwd: home, parentSession: path(rootId) }),
						),
					);
					await appendFile(
						path(rootId),
						jsonl(subRecord(chosen.key, path(rebound))),
					);
					expect(
						await daemon.service.subagents.attachmentForwardScope(
							parent.agent.id,
							child.id,
							chosen.id,
						),
					).toBeUndefined();
					expect(
						await daemon.service.subagents.attachmentForwardScope(
							parent.agent.id,
							child.id,
							rebound,
						),
					).not.toBe(savedScope);
				} finally {
					parent.client.close();
				}
			});
		}));

	test("pi child metadata is indexed across appends, partial rows, replacement, and truncation", () =>
		withDaemon(async ({ daemon, home }) => {
			const path = join(home, "journal");
			const readKeys: string[] = [];
			const save = (row: Record<string, unknown>) => {
				readKeys.push(String(row.id));
				return { id: row.id };
			};
			let index = new PiJournalIndex(daemon.store.db);
			const scan = async () => {
				const f = await open(path, "r");
				try {
					await index.update(f, path, save);
				} finally {
					await f.close();
				}
			};
			await writeFile(
				path,
				jsonl(subRecord("old", "z", 1, `escaped ${'\\"'.repeat(80000)}`)),
			);
			await scan();
			await scan();
			expect(readKeys).toEqual(["old"]);
			const part = jsonl(subRecord("new", "z", 1));
			await appendFile(path, part.slice(0, -2));
			await scan();
			expect(index.records(path, "new")).toEqual([]);
			index = new PiJournalIndex(daemon.store.db);
			await appendFile(path, part.slice(-2));
			await scan();
			expect(readKeys).toEqual(["old", "new"]);
			expect(index.records(path, "old")).toEqual([{ id: "old" }]);
			await writeFile(path, jsonl(subRecord("truncated", "", 2)));
			await scan();
			expect(index.records(path).map((x) => x.id)).toEqual(["truncated"]);
			await writeFile(`${path}.new`, jsonl(subRecord("replacement", "", 3)));
			await rename(`${path}.new`, path);
			await scan();
			expect(index.records(path).map((x) => x.id)).toEqual(["replacement"]);
		}));

	test("old exact pi child links survive a long journal, the list limit, and a daemon restart", async () => {
		const { daemon: first, home, cleanup } = await startDaemon();
		let daemon = first;
		await withEnv({ PI_CODING_AGENT_DIR: home }, async () => {
			const dir = join(home, "sessions", "--work--");
			await mkdir(dir, { recursive: true });
			const rootId = crypto.randomUUID();
			const root = join(dir, `native_${rootId}.jsonl`);
			const now = Date.now();
			const children = Array.from({ length: 210 }, (_, i) => ({
				key: `abcd1234-1234-${(0x400 + i).toString(16)}`,
				id: crypto.randomUUID(),
			}));
			const paths = children.map((c) => join(dir, `native_${c.id}.jsonl`));
			await Promise.all(
				children.map((c, i) =>
					writeFile(
						paths[i]!,
						jsonl(
							piSession(c.id, { cwd: home, parentSession: root }),
							piEntry("user", [{ type: "text", text: `private ${c.id}` }], {
								id: "msg",
							}),
						),
					),
				),
			);
			await writeFile(
				root,
				jsonl(
					piSession(rootId, { cwd: home }),
					subRecord(
						children[0]!.key,
						paths[0]!,
						now,
						"x".repeat(3 * 1024 * 1024),
					),
					...children
						.slice(1)
						.map((c, i) => subRecord(c.key, paths[i + 1]!, now + i + 1)),
				),
			);
			let parent: Awaited<ReturnType<typeof agentClient>> | undefined;
			try {
				for (const pid of [process.pid, process.pid + 100]) {
					if (pid !== process.pid) {
						await daemon.stop();
						daemon = new Daemon({
							socket: socketPathFor(home),
							db: join(home, "pulsar.db"),
							scan: false,
							remote: { mode: "off" },
						});
						expect(await daemon.start()).toBe(true);
					}
					parent = await agentClient(
						registration({
							harness: "pi",
							sessionId: null,
							pid,
							role: "extension",
							resumeKey: `pi:${rootId}`,
						}),
					);
					const id = `${parent.agent.id}/sub:${children[0]!.key}`;
					const list = await daemon.service.subagents.list(parent.agent.id);
					expect(list.items.length).toBe(200);
					expect(list.items.some((c) => c.id === id)).toBe(false);
					const archived = await daemon.service.subagents.get(id);
					expect(archived.piResumeSessionId).toBe(children[0]!.id);
					const page = await daemon.service.transcripts.page(id);
					expect(
						page.events.some((e) =>
							e.text.includes(`private ${children[0]!.id}`),
						),
					).toBe(true);
					if (pid === process.pid) {
						const key = "abce1234-1234-400";
						const sdk = crypto.randomUUID();
						const file = join(dir, `native_${sdk}.jsonl`);
						await parent.client.call("pi.child", {
							action: "started",
							key,
							name: "same name",
						});
						await writeFile(
							file,
							jsonl(piSession(sdk, { cwd: home, parentSession: root })),
						);
						await parent.client.call("pi.child", { action: "finished", key });
						await appendFile(root, jsonl(subRecord(key, file, Date.now())));
						const saved = await daemon.service.subagents.get(
							`${parent.agent.id}/sub:${key}`,
						);
						expect(saved.piResumeSessionId).toBe(sdk);
						expect(saved.hasTranscript).toBe(true);
					}
					parent.client.close();
					parent = undefined;
				}
			} finally {
				parent?.client.close();
				await daemon.stop();
				cleanup();
			}
		});
	});

	test("a native pi host steers and stops only the addressed child", () =>
		withDaemon(async ({ daemon }) => {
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
			const { bus, adapter } = setupPiBus(parent.client);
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
			const slot = Symbol.for("pi-subagents:manager");
			try {
				adapter.connected();
				bus.emit("subagents:started", {
					id: "pi-review",
					type: "reviewer",
					description: "Inspect a fixture",
				});
				bus.emit("subagents:started", { id: "pi-other", type: "critic" });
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
				bus.emit("subagents:usage", {
					id: "pi-review",
					model: "fixture/alpha",
				});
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
				bus.emit("subagents:usage", {
					id: "pi-review",
					model: "fixture/beta",
				});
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
				expect(
					(await controls.commands(id)).commands.map((c) => c.name),
				).toEqual(["skill:review"]);
				expect(
					await rejectionOf(
						controls.commands(`${parent.agent.id}/sub:pi-other`),
					),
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
				}>("send", {
					to: `agent:${otherId}`,
					body: "private",
					priority: "urgent",
				});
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
					() =>
						daemon.store.receipt(receipt.message.id, id)?.state === "delivered",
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
				Reflect.deleteProperty(globalThis, slot);
				adapter.close();
				parent.client.close();
				sender.client.close();
			}
		}));

	test("native pi uploads and transcripts use only the exact first-level SDK session", () =>
		withDaemon(async ({ daemon, home }) => {
			await withEnv({ PI_CODING_AGENT_DIR: home }, async () => {
				const parentId = "11111111-1111-4111-8111-111111111111";
				const targetId = "22222222-2222-4222-8222-222222222222";
				const otherId = "33333333-3333-4333-8333-333333333333";
				const foreignId = "44444444-4444-4444-8444-444444444444";
				const png = Buffer.from(
					"iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAAC0lEQVR42mNgAAIAAAUAAen63NgAAAAASUVORK5CYII=",
					"base64",
				);
				const row = (id: string, text: string, image = false) =>
					rec({
						type: "message",
						id,
						timestamp: new Date().toISOString(),
						message: {
							role: "user",
							content: [
								{ type: "text", text },
								...(image
									? [
											{
												type: "image",
												mimeType: "image/png",
												data: png.toString("base64"),
											},
										]
									: []),
							],
						},
					});
				const root = join(home, "sessions", "--work--");
				await mkdir(root, { recursive: true });
				const path = (id: string) => join(root, `native_${id}.jsonl`);
				const rootFile = path(parentId);
				await writeFile(
					rootFile,
					jsonl(piSession(parentId, { cwd: home })) +
						row("parent", "Parent only"),
				);
				await writeFile(
					path(targetId),
					jsonl(piSession(targetId, { cwd: home, parentSession: rootFile })) +
						row("initial", "Existing child text"),
				);
				await writeFile(
					path(otherId),
					jsonl(
						piSession(otherId, { cwd: home, parentSession: path(foreignId) }),
					) + row("other", "Other parent only"),
				);
				await writeFile(
					path(foreignId),
					jsonl(piSession(foreignId, { cwd: home })),
				);
				const parent = await agentClient(
					registration({
						harness: "pi",
						sessionId: null,
						pid: process.pid,
						role: "extension",
						resumeKey: `pi:${parentId}`,
					}),
				);
				const target = `${parent.agent.id}/sub:target`;
				const sibling = `${parent.agent.id}/sub:sibling`;
				const { bus, adapter } = setupPiBus(parent.client);
				const images: string[] = [];
				const session = (id: string, image: boolean) => ({
					sessionManager: {
						getSessionId: () => id,
						getSessionFile: () => path(id),
					},
					model: { input: image ? ["text", "image"] : ["text"] },
					async steer(text: string, blocks: { data: string }[]) {
						if (id !== targetId) throw new Error("Wrong child");
						images.push(...blocks.map((x) => x.data));
						await appendFile(path(id), row("upload", text, true));
					},
				});
				const targetSession = session(targetId, true);
				const siblingSession = session(otherId, false);
				const slot = Symbol.for("pi-subagents:manager");
				const previousSlot = Object.getOwnPropertyDescriptor(globalThis, slot);
				Object.defineProperty(globalThis, slot, {
					configurable: true,
					value: {
						getRecord(key: string) {
							return {
								id: key,
								status: "running",
								session: key === "target" ? targetSession : siblingSession,
							};
						},
					},
				});
				const svc = daemon.service;
				let off = () => {};
				try {
					adapter.connected();
					for (const key of ["target", "sibling"])
						bus.emit("subagents:started", { id: key, type: key });
					await until(async () =>
						(await svc.subagents.list(parent.agent.id)).items.some(
							(x) => x.id === target && x.hasTranscript,
						),
					);
					expect(
						(await svc.transcripts.page(target)).events.map((e) => e.text),
					).toEqual(["Existing child text"]);
					expect((await svc.transcripts.page(sibling)).available).toBe(false);
					const liveText: string[] = [];
					off = svc.transcripts.subscribe(target, (batch) => {
						for (const event of batch) liveText.push(event.text);
					});
					await svc.transcripts.ready(target);
					const human = {
						kind: "human",
						login: "fixture@example.test",
						node: "phone",
						verified: true,
					} as const;
					const upload = (await svc.acting.run(
						human,
						"attachments.upload",
						{ agent: target },
						{
							nonce: "pi-child-image-test-01",
							files: [
								{
									name: "fixture.png",
									type: "image/png",
									size: png.length,
									sha256: createHash("sha256").update(png).digest("hex"),
								},
							],
						},
					)) as { upload: string };
					const saved = (
						await svc.attachments.write(
							human.login,
							target,
							upload.upload,
							0,
							0,
							png,
						)
					).file!;
					expect(saved.imageDelivery).toBe("inline");
					await expect(
						svc.app.send(human, {
							ids: [sibling],
							imageRefs: [saved.imageRef!],
						}),
					).rejects.toMatchObject({ code: "bad_request" });
					const sent = await svc.app.send(human, {
						ids: [target],
						body: "New image",
						imageRefs: [saved.imageRef!],
						priority: "urgent",
					});
					if (sent.dryRun) throw Error("expected send");
					await until(
						() =>
							svc.store.receipt(sent.message.id, target)?.state === "delivered",
					);
					expect(images).toEqual([png.toString("base64")]);
					await until(
						() => liveText.some((text) => text.includes("New image")),
						4000,
					);
					const page = await svc.transcripts.page(target);
					const image = page.events.flatMap((e) => e.images ?? [])[0]!;
					expect((await svc.transcripts.image(target, image.id)).data).toEqual(
						png,
					);
					await expect(
						svc.transcripts.image(sibling, image.id),
					).rejects.toMatchObject({ code: "not_found" });
					await appendFile(
						rootFile,
						jsonl(
							subRecord("target", path(targetId)),
							subRecord("sibling", path(otherId)),
						),
					);
					bus.emit("subagents:completed", {
						id: "target",
						status: "completed",
					});
					await until(async () =>
						(await svc.subagents.list(parent.agent.id)).items.some(
							(x) => x.id === target && x.state === "done",
						),
					);
					parent.client.close();
					const resumed = await agentClient(
						registration({
							harness: "pi",
							sessionId: null,
							pid: process.pid + 1,
							role: "extension",
							resumeKey: `pi:${parentId}`,
						}),
					);
					try {
						const results = await svc.subagents.list(resumed.agent.id);
						expect(results.items.map((x) => x.id)).toEqual([
							`${resumed.agent.id}/sub:target`,
						]);
						expect(
							(await svc.transcripts.page(results.items[0]!.id)).events.some(
								(e) => e.text.includes("New image"),
							),
						).toBe(true);
					} finally {
						resumed.client.close();
					}
				} finally {
					off();
					adapter.close();
					parent.client.close();
					if (previousSlot)
						Object.defineProperty(globalThis, slot, previousSlot);
					else Reflect.deleteProperty(globalThis, slot);
				}
			});
		}));
});
