import { expect, test } from "bun:test";
import { createHmac } from "node:crypto";
import { once } from "node:events";
import { mkdir, writeFile } from "node:fs/promises";
import { connect } from "node:net";
import { dirname, join } from "node:path";
import { hash, indexFile, logFile } from "../src/harnesses/acp-child-index.ts";
import type { AcpChildren } from "../src/harnesses/acp-children.ts";
import { KiloEvents } from "../src/harnesses/kilo-events.ts";
import { prepareKiloPlugin } from "../src/harnesses/kilo-plugin.ts";
import { readFrames, writeFrame } from "../src/rpc.ts";
import { withDaemon, withTempDir } from "./helpers.ts";

test("native Kilo events require verified host, exact ancestry, and public part type", () =>
	withTempDir("pulsar-kilo-event-", async (temp) => {
		const path = join(temp, "ev");
		const [root, child, sibling] = [
			"ses_11111111",
			"ses_22222222",
			"ses_33333333",
		];
		const service = new KiloEvents(path, "fixture");
		const parent = new Map<string, string>();
		const [parts, states, tools]: [string[], string[], string[]] = [[], [], []];
		const children = {
			announced: (id: string) => parent.has(id),
			ownedBy: (id: string, p: string) => parent.get(id) === p,
			update(
				p: string,
				v: {
					sessionUpdate: string;
					sessionId: string;
					title?: string;
					state?: { state: string };
				},
			) {
				if (v.sessionUpdate === "subagent_update") {
					if (!parent.has(v.sessionId)) parent.set(v.sessionId, p);
					if (v.title || v.state)
						states.push([v.sessionId, v.title, v.state?.state].join(" "));
				} else tools.push(`${p} ${v.sessionUpdate}`);
			},
			recordNativeText: (id: string, key: string, role: string, text: string) =>
				parts.push([id, key, role, text].join(" ")),
		};
		const complete = Promise.withResolvers<void>();
		service.onStatus = (p, id, status) => {
			if (p === root && id === child && status === "completed")
				complete.resolve();
		};
		service.deliveryEcho = (_, text) => text === "DELIVERY";
		try {
			await service.listen();
			service.bind(root, children as unknown as AcpChildren);
			const bad = connect(path);
			const badClosed = once(bad, "close");
			readFrames(bad, () => writeFrame(bad, { event: "prove", data: "wrong" }));
			await badClosed;

			const socket = connect(path);
			readFrames(socket, (f) => {
				if (!("event" in f)) return;
				if (f.event === "challenge")
					writeFrame(socket, {
						event: "prove",
						data: createHmac("sha256", "fixture")
							.update(`kilo-events:${f.data}`)
							.digest("hex"),
					});
				if (f.event !== "owned") return;
				const pub = (p: string[], v: object) =>
					writeFrame(socket, { event: "child", data: { path: p, ...v } });
				const t = (text: string, role = "assistant") => ({
					type: "text",
					id: "prt_12345678",
					role,
					text,
				});
				pub([sibling, child], { status: "running", part: t("foreign") });
				pub([root], { part: t("duplicate root") });
				pub([root, child], {
					status: "running",
					meta: { title: "Actual child", cwd: "/scratch" },
				});
				pub([root, sibling, child], { part: t("reparented") });
				pub([root, child], { part: { ...t("private"), type: "reasoning" } });
				pub([root, child], { part: t("DELIVERY", "user") });
				pub([root, child], { part: t("Answer") });
				pub([root, child], {
					part: {
						id: "prt_33333333",
						type: "tool",
						name: "read",
						callId: "call_1",
						input: {},
						output: "public output",
					},
				});
				pub([root, child], { status: "completed" });
			});
			await complete.promise;
			expect(parts).toEqual([`${child} prt_12345678 assistant Answer`]);
			expect(tools).toEqual([
				`${child} tool_call`,
				`${child} tool_call_update`,
			]);
			expect(states).toEqual(
				expect.arrayContaining([
					`${child} Actual child running`,
					`${child}  idle`,
				]),
			);
			socket.destroy();
		} finally {
			service.close();
		}
	}));

test("restored Kilo host pages exact descendants, suppresses saved parts & tolerates missing socket", () =>
	withDaemon(async () => {
		await withTempDir("pulsar-kilo-restore-", async (dir) => {
			const [root, a, b, foreign, otherRoot] = [
				"ses_aaaaaaaa",
				"ses_bbbbbbbb",
				"ses_cccccccc",
				"ses_dddddddd",
				"ses_eeeeeeee",
			];
			const socketPath = join(dir, "ev");
			const receiver = new KiloEvents(socketPath, "fixture");
			const seen = new Map<string, string>();
			const [emitted, resumed]: [string[], string[]] = [[], []];
			const children = {
				announced: (id: string) => seen.has(id),
				ownedBy: (id: string, p: string) => seen.get(id) === p,
				update: (p: string, e: { sessionId: string }) =>
					seen.set(e.sessionId, p),
				recordNativeText: (
					id: string,
					k: string,
					_r: string,
					text: string,
					ts: number,
				) => emitted.push([id, k, text, ts].join(" ")),
			};
			try {
				const idx = indexFile("kilo", root);
				await mkdir(dirname(idx), { recursive: true });
				await writeFile(
					idx,
					JSON.stringify(
						[a, b].map((id) => ({ key: hash(id), sessionId: id })),
					),
				);
				await writeFile(
					logFile("kilo", root, hash(a)),
					`${JSON.stringify({ id: `acp:native:${hash("prt_aaaaaaaa")}` })}\n`,
				);
				await receiver.listen();
				const env: NodeJS.ProcessEnv = {};
				await prepareKiloPlugin(env, dir, "tool fixture", {
					path: socketPath,
					key: "fixture",
				});
				const host = (
					await import(JSON.parse(env.KILO_CONFIG_CONTENT!).plugin[0])
				).default;
				const complete = Promise.withResolvers<void>();
				receiver.onStatus = (_p, id, state) => {
					if (state === "completed") {
						resumed.push(id);
						if (id === b) complete.resolve();
					}
				};
				await receiver.bind(root, children as unknown as AcpChildren, true);
				const row = (id: string, parentID: string) => ({
					id,
					parentID,
					title: id,
				});
				const msg = (id: string, old: boolean) => ({
					info: {
						id: (old ? "old" : "new") + id,
						sessionID: id,
						role: "assistant",
						time: { created: old ? 100 : 200 },
					},
					parts: [
						{
							id: old ? "prt_aaaaaaaa" : "prt_bbbbbbbb",
							messageID: (old ? "old" : "new") + id,
							sessionID: id,
							type: "text",
							text: id + (old ? "old" : "new"),
							time: { start: old ? 100 : 200, end: 201 },
						},
					],
				});
				await host({
					client: {
						session: {
							get: async ({ path: { id } }: { path: { id: string } }) => ({
								data: row(id, id === foreign ? otherRoot : root),
							}),
							children: async ({ path: { id } }: { path: { id: string } }) => ({
								data:
									id === root
										? [row(a, root), row(foreign, root), row(b, root)]
										: [],
							}),
							status: async () => ({ data: {} }),
							messages: async ({
								path: { id },
								query: { before },
							}: {
								path: { id: string };
								query: { before?: string };
							}) => ({
								data: [msg(id, !!before)],
								response: {
									headers: new Headers(
										before ? {} : { "X-Next-Cursor": "previous" },
									),
								},
							}),
						},
					},
				});
				await complete.promise;
				expect([resumed, seen.has(foreign), emitted]).toEqual([
					[a, b],
					false,
					[
						`${a} prt_bbbbbbbb ${a}new 200`,
						`${b} prt_aaaaaaaa ${b}old 100`,
						`${b} prt_bbbbbbbb ${b}new 200`,
					],
				]);

				const offEnv: NodeJS.ProcessEnv = {};
				const offDir = join(dir, "off");
				await mkdir(offDir, { recursive: true });
				await prepareKiloPlugin(offEnv, offDir, "test", {
					path: join(dir, "missing"),
					key: "events",
				});
				const offHost = (
					await import(JSON.parse(offEnv.KILO_CONFIG_CONTENT!).plugin[0])
				).default;
				await offHost({ client: {} });
			} finally {
				receiver.close();
			}
		});
	}));
