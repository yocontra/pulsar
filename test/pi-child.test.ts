import { describe, expect, test } from "bun:test";
import { createHash } from "node:crypto";
import { EventEmitter } from "node:events";
import { appendFile, mkdir, open, rename, writeFile } from "node:fs/promises";
import { join } from "node:path";
import {
	bindPiChildControls,
	piChildMessaging,
	piChildToolSession,
} from "../src/extension-pi-children.ts";
import { PiJournalIndex } from "../src/harnesses/pi-child-journal.ts";
import {
	agentClient,
	registration,
	rejectionOf,
	until,
	withDaemon,
	withEnv,
} from "./helpers.ts";
import { jsonl, piSession } from "./transcript-builders.ts";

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
		type: "reviewer",
		...(result !== undefined ? { result } : {}),
		sessionFile,
		status: "completed",
		startedAt: completedAt - 1000,
		completedAt,
	},
});
const piParent = (pid: number, resumeKey: string, sessionFile?: string) =>
	registration({
		harness: "pi",
		pid,
		sessionId: null,
		role: "extension",
		resumeKey,
		...(sessionFile ? { sessionFile } : {}),
	});

describe("pi child subagents", () => {
	test("finished child resumes only via verified parent & rebound invalidates scope", () =>
		withDaemon(({ daemon, home }) =>
			withEnv({ PI_CODING_AGENT_DIR: home }, async () => {
				const rootId = crypto.randomUUID();
				const chosen = { key: "12345678-1234-413", id: crypto.randomUUID() };
				const folder = join(home, "sessions", "--example--");
				await mkdir(folder, { recursive: true });
				const file = (id: string) => join(folder, `native_${id}.jsonl`);
				await writeFile(
					file(rootId),
					jsonl(
						piSession(rootId, { cwd: home }),
						subRecord(chosen.key, file(chosen.id)),
					),
				);
				await writeFile(
					file(chosen.id),
					jsonl(
						piSession(chosen.id, { cwd: home, parentSession: file(rootId) }),
					),
				);
				const parent = await agentClient(
					piParent(process.pid, `pi:${rootId}`, file(rootId)),
				);
				try {
					const user = { kind: "human", login: "op", node: "test" } as const;
					const subs = daemon.service.subagents;
					const child = (await subs.list(parent.agent.id)).items.find((r) =>
						r.id.endsWith(chosen.key),
					)!;
					expect(child.piResumeSessionId).toBe(chosen.id);
					expect(child.canForwardAttachments).toBe(true);
					const scope = await subs.attachmentForwardScope(
						parent.agent.id,
						child.id,
						chosen.id,
					);
					expect(scope).toEqual(expect.stringMatching(/\S/));
					await expect(
						daemon.service.app.send(user, { ids: [child.id], body: "x" }),
					).rejects.toMatchObject({ code: "subagent_unreachable" });
					const body = 'Read this:\n"resume":"sibling"';
					const send = () =>
						daemon.service.app.send(user, {
							ids: [child.id],
							body,
							viaParent: true,
							clientId: "resume-pi-spec",
						});
					const [sent, retry] = await Promise.all([send(), send()]);
					if (sent.dryRun || retry.dryRun) throw Error("Expected delivery");
					expect(sent.message.id).toBe(retry.message.id);
					expect(JSON.parse(sent.message.body.split("\n\n")[1]!)).toMatchObject(
						{ resume: chosen.key, prompt: body },
					);

					const rebound = crypto.randomUUID();
					await writeFile(
						file(rebound),
						jsonl(
							piSession(rebound, { cwd: home, parentSession: file(rootId) }),
						),
					);
					await appendFile(
						file(rootId),
						jsonl(subRecord(chosen.key, file(rebound))),
					);
					expect(
						await subs.attachmentForwardScope(
							parent.agent.id,
							child.id,
							chosen.id,
						),
					).toBeUndefined();
					expect(
						await subs.attachmentForwardScope(
							parent.agent.id,
							child.id,
							rebound,
						),
					).not.toBe(scope);
				} finally {
					parent.client.close();
				}
			}),
		));

	test("journal partials/rename, live steer/stop, controls & inline images", () =>
		withDaemon(({ daemon, home }) =>
			withEnv({ PI_CODING_AGENT_DIR: home }, async () => {
				const jPath = join(home, "journal");
				const keys: string[] = [];
				let index = new PiJournalIndex(daemon.store.db);
				const scan = async () => {
					const f = await open(jPath, "r");
					try {
						await index.update(f, jPath, (row) => {
							keys.push(String(row.id));
							return { id: row.id };
						});
					} finally {
						await f.close();
					}
				};
				await writeFile(jPath, jsonl(subRecord("old", "z", 1, "done")));
				await scan();
				const part = jsonl(subRecord("new", "z", 1));
				await appendFile(jPath, part.slice(0, -2));
				await scan();
				expect(index.records(jPath, "new")).toEqual([]);
				index = new PiJournalIndex(daemon.store.db);
				await appendFile(jPath, part.slice(-2));
				await scan();
				expect(keys).toEqual(["old", "new"]);
				await writeFile(`${jPath}.new`, jsonl(subRecord("replacement", "", 3)));
				await rename(`${jPath}.new`, jPath);
				await scan();
				expect(index.records(jPath).map((x) => x.id)).toEqual(["replacement"]);

				const uid = (n: number) =>
					`${String(n).repeat(8)}-${String(n).repeat(4)}-4${String(n).repeat(3)}-8${String(n).repeat(3)}-${String(n).repeat(12)}`;
				const [parentId, targetId] = [uid(1), uid(2)];
				const png = Buffer.from(
					"iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAAC0lEQVR42mNgAAIAAAUAAen63NgAAAAASUVORK5CYII=",
					"base64",
				);
				const row = (id: string, text: string, img = false) =>
					`${JSON.stringify({ type: "message", id, timestamp: new Date().toISOString(), message: { role: "user", content: [{ type: "text", text }, ...(img ? [{ type: "image", mimeType: "image/png", data: png.toString("base64") }] : [])] } })}\n`;
				const sRoot = join(home, "sessions", "--work--");
				await mkdir(sRoot, { recursive: true });
				const file = (id: string) => join(sRoot, `native_${id}.jsonl`);
				await writeFile(
					file(parentId),
					jsonl(piSession(parentId, { cwd: home })),
				);
				await writeFile(
					file(targetId),
					jsonl(
						piSession(targetId, { cwd: home, parentSession: file(parentId) }),
					) + row("init", "Existing child"),
				);

				const [parent, sender] = await Promise.all([
					agentClient(piParent(process.pid, `pi:${parentId}`)),
					agentClient(registration({ name: "Sender", harness: "codex" })),
				]);
				const bus = new EventEmitter();
				const adapter = piChildMessaging(
					{
						emit: (k, v) => bus.emit(k, v),
						on: (k, fn) => {
							bus.on(k, fn);
							return () => bus.off(k, fn);
						},
					},
					parent.client,
				);
				const received: Array<[string, string]> = [];
				for (const action of ["ping", "steer", "stop"]) {
					const ch = `subagents:rpc:${action}`;
					bus.on(ch, ({ requestId, agentId }) => {
						if (action !== "ping") received.push([action, agentId]);
						bus.emit(`${ch}:reply:${requestId}`, {
							success: true,
							...(action === "ping" ? { data: { version: 2 } } : {}),
						});
					});
				}
				const slot = Symbol.for("pi-subagents:manager");
				const svc = daemon.service;
				const [images, cmds]: [string[], string[]] = [[], []];
				const [mgr, sib] = [
					{
						getSessionId: () => targetId,
						getSessionFile: () => file(targetId),
					},
					{ getSessionId: () => "pi-sibling" },
				];
				const records = new Map<string, unknown>([
					[
						"pi-review",
						{
							sessionManager: mgr,
							isStreaming: true,
							model: { input: ["text", "image"] },
							steer: async (l: string, b?: { data: string }[]) => {
								cmds.push(l);
								if (b) {
									images.push(...b.map((x) => x.data));
									await appendFile(file(targetId), row("up", l, true));
								}
							},
						},
					],
					[
						"pi-other",
						{ sessionManager: sib, isStreaming: true, steer: async () => {} },
					],
				]);
				Object.defineProperty(globalThis, slot, {
					configurable: true,
					value: {
						getRecord: (k: string) =>
							records.has(k) && {
								id: k,
								status: "running",
								session: records.get(k),
							},
					},
				});
				try {
					adapter.connected();
					bus.emit("subagents:started", { id: "pi-review", type: "reviewer" });
					bus.emit("subagents:started", { id: "pi-other", type: "critic" });
					const [id, otherId] = [
						`${parent.agent.id}/sub:pi-review`,
						`${parent.agent.id}/sub:pi-other`,
					];
					const findRow = async () =>
						(await svc.subagents.list(parent.agent.id)).items.find(
							(r) => r.id === id,
						);
					await until(async () => Boolean((await findRow())?.canStop));
					bus.emit("subagents:usage", {
						id: "pi-review",
						model: "fixture/alpha",
					});
					bus.emit("subagents:usage", {
						id: "pi-review",
						model: "wrong-nested",
						parentAgentId: "pi-other",
					});
					await until(async () => (await findRow())?.model === "fixture/alpha");
					await expect(
						sender.client.call("pi.child", {
							action: "finished",
							key: "pi-review",
						}),
					).rejects.toMatchObject({ code: "forbidden" });

					bindPiChildControls(
						{ getCommands: () => [{ name: "skill:review", source: "skill" }] },
						{ sessionManager: mgr },
					);
					await until(async () => (await findRow())?.canCommands === true);
					expect(
						(await svc.controls.commands(id)).commands.map((c) => c.name),
					).toEqual(["skill:review"]);
					expect(
						(
							await svc.controls.run(
								svc.registry.connectedSubagent(id)!,
								"/skill:review exact",
							)
						).result,
					).toBe("ok");
					expect(cmds).toEqual(["/skill:review exact"]);

					const src = piChildToolSession(mgr)!;
					expect(piChildToolSession({ ...mgr })).toBeNull();
					const priv = await src.call<{
						message: { fromId: string; id: string };
					}>("send", {
						to: `agent:${otherId}`,
						body: "private",
						priority: "urgent",
					});
					expect(priv.message.fromId).toBe(id);
					await until(
						() =>
							daemon.store.receipt(priv.message.id, otherId)?.state ===
							"delivered",
					);
					expect(
						(
							await piChildToolSession(sib)!.call<{
								messages: { id: string }[];
							}>("history", {})
						).messages.some((r) => r.id === priv.message.id),
					).toBe(true);

					await svc.transcripts.ready(id);
					const human = {
						kind: "human",
						login: "fixture@example.test",
						node: "phone",
						verified: true,
					} as const;
					const up = (await svc.acting.run(
						human,
						"attachments.upload",
						{ agent: id },
						{
							nonce: "pi-child-image-test-01",
							files: [
								{
									name: "f.png",
									type: "image/png",
									size: png.length,
									sha256: createHash("sha256").update(png).digest("hex"),
								},
							],
						},
					)) as { upload: string };
					const saved = (
						await svc.attachments.write(human.login, id, up.upload, 0, 0, png)
					).file!;
					expect(saved.imageDelivery).toBe("inline");
					await expect(
						svc.app.send(human, {
							ids: [otherId],
							imageRefs: [saved.imageRef!],
						}),
					).rejects.toMatchObject({ code: "bad_request" });
					const sent = await svc.app.send(human, {
						ids: [id],
						body: "New image",
						imageRefs: [saved.imageRef!],
						priority: "urgent",
					});
					if (sent.dryRun) throw Error("expected send");
					await until(
						() => svc.store.receipt(sent.message.id, id)?.state === "delivered",
					);
					expect(images).toEqual([png.toString("base64")]);
					const img = (await svc.transcripts.page(id)).events.flatMap(
						(e) => e.images ?? [],
					)[0]!;
					expect((await svc.transcripts.image(id, img.id)).data).toEqual(png);
					await expect(
						svc.transcripts.image(otherId, img.id),
					).rejects.toMatchObject({ code: "not_found" });

					expect(
						(await svc.interrupts.stop({ kind: "terminal" }, id)).result,
					).toBe("pending");
					bus.emit("subagents:failed", { id: "pi-review", status: "stopped" });
					expect((await rejectionOf(src.call("list", {}))).message).toContain(
						"ended",
					);
					expect(received).toContainEqual(["stop", "pi-review"]);
					await until(async () => (await findRow())?.state === "done");
				} finally {
					Reflect.deleteProperty(globalThis, slot);
					adapter.close();
					parent.client.close();
					sender.client.close();
				}
			}),
		));
});
