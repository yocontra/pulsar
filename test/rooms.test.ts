import { afterEach, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { RoomDetail, RoomSummary } from "../src/http/wire.ts";
import type { Tool } from "../src/mcp-server.ts";
import { registerPulsarTools } from "../src/mcp-tools.ts";
import { extractMentions } from "../src/service/rooms.ts";
import { SCHEMA_VERSION, Store } from "../src/store.ts";
import type { PublicAgent } from "../src/types.ts";
import { agentClient, registration, withDaemon } from "./helpers.ts";
import { createHttpRig, createServiceRig } from "./http-harness.ts";

const OWNER = "me@example.com";
const toolsFor = (
	agent: PublicAgent,
	call: <T = unknown>(m: string, p: Record<string, unknown>) => Promise<T>,
) => {
	const tools = new Map<string, Tool>();
	registerPulsarTools(
		(t) => tools.set(t.name, t),
		async () => ({ me: agent, call }),
	);
	return tools;
};

describe("Bus rooms, swarm boards, committee & advisor", () => {
	const dirs: string[] = [],
		cleanups: Array<() => Promise<void> | void> = [];
	afterEach(async () => {
		for (const fn of cleanups.splice(0)) await fn();
		for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
	});

	test("room migration, extractMentions & swarm board wake rules", async () => {
		const dir = mkdtempSync(join(tmpdir(), "pulsar-rooms-db-"));
		dirs.push(dir);
		const dbPath = join(dir, "state.db"),
			s1 = new Store(dbPath);
		s1.upsertRoom({
			slug: "ops-release",
			title: "Release Ops",
			goal: "Ship v3 cleanly",
			kind: "room",
			createdBy: "claude:1",
			createdByName: "coord",
		});
		expect(
			s1.appendRoomMessageGuarded(
				{
					id: "rm_1",
					roomSlug: "ops-release",
					fromId: "claude:1",
					fromName: "coord",
					body: "Hello @alice!",
					mentions: ["alice"],
					pinned: true,
				},
				{},
			),
		).toMatchObject({ status: "ok", message: { seq: 1 } });
		s1.close();
		const s2 = new Store(dbPath);
		expect([
			s2.version(),
			s2.getRoom("ops-release")?.goal,
			s2.listRoomMessages("ops-release").length,
			extractMentions("Hey @codex@api, check (@reviewer) and @all."),
		]).toEqual([
			SCHEMA_VERSION,
			"Ship v3 cleanly",
			1,
			["codex@api", "reviewer", "all"],
		]);
		s2.close();

		const { service, attachExtension, close } = createServiceRig();
		cleanups.push(close);
		const ext = (sessionId: string, name: string, harness: string) =>
				attachExtension({ sessionId, name, harness, cwd: process.cwd() }),
			coord = ext("s_coord", "coord", "claude"),
			workerA = ext("s_wa", "worker-a", "codex"),
			workerB = ext("s_wb", "worker-b", "claude"),
			roomEvents: Array<{ slug: string; action: string }> = [];
		cleanups.push(
			service.events.on("room", (e) =>
				roomEvents.push({ slug: e.slug, action: e.action }),
			),
		);
		const silent = (await service.handle(coord.caller, "send", {
			to: "room:swarm-auth",
			body: "Initial board created.",
			title: "Auth Swarm",
			goal: "Migrate session store",
			kind: "swarm",
			members: [`agent:${workerA.agent.id}`, `agent:${workerB.agent.id}`],
			pinned: true,
		})) as {
			roomMessage: { seq: number; pinned: boolean };
			receipts: unknown[];
		};
		expect([
			silent.roomMessage.seq,
			silent.roomMessage.pinned,
			silent.receipts.length,
			workerA.events.filter((r) => r.event === "message").length,
		]).toEqual([1, true, 0, 0]);
		expect(
			(
				(await service.handle(coord.caller, "send", {
					to: "room:swarm-auth",
					body: "@worker-a claim",
				})) as { receipts: Array<{ agentId: string }> }
			).receipts.map((r) => r.agentId),
		).toEqual([workerA.agent.id]);
		expect(workerB.events.filter((r) => r.event === "message")).toHaveLength(0);
		const broadcast = (await service.handle(coord.caller, "send", {
			to: "room:swarm-auth",
			body: "@all status check.",
		})) as { receipts: Array<{ agentId: string }> };
		expect(new Set(broadcast.receipts.map((r) => r.agentId))).toEqual(
			new Set([workerA.agent.id, workerB.agent.id]),
		);
		expect([
			(
				(await service.handle(coord.caller, "agents.inspect", {
					agent: "room:swarm-auth",
				})) as { text: string }
			).text.includes("Migrate session store"),
			roomEvents.some((e) => e.slug === "swarm-auth" && e.action === "created"),
		]).toEqual([true, true]);
	});

	test("rooms.create on an existing room keeps the fields it does not send", async () => {
		const { service, store, attachExtension, close } = createServiceRig();
		cleanups.push(close);
		const ext = (sessionId: string, name: string) =>
				attachExtension({ sessionId, name, cwd: process.cwd() }),
			coord = ext("s_keep_coord", "keep-coord"),
			worker = ext("s_keep_worker", "keep-worker"),
			create = async (p: Record<string, unknown>) =>
				(
					(await service.handle(coord.caller, "rooms.create", {
						slug: "keep-swarm",
						...p,
					})) as { room: RoomSummary }
				).room;
		await create({ title: "My Swarm", kind: "swarm", goal: "Ship it" });
		const updated = await create({ members: [`agent:${worker.agent.id}`] });
		expect([updated.title, updated.kind, updated.goal]).toEqual([
			"My Swarm",
			"swarm",
			"Ship it",
		]);
		expect([
			store.getRoomMember("keep-swarm", coord.agent.id)?.role,
			store.getRoomMember("keep-swarm", worker.agent.id)?.role,
		]).toEqual(["coordinator", "worker"]);
		expect((await create({ goal: null })).goal ?? null).toBeNull();
		store.archiveRoom("keep-swarm");
		const renamed = await create({ title: "Renamed" });
		expect([renamed.title, renamed.kind, renamed.archived]).toEqual([
			"Renamed",
			"swarm",
			false,
		]);
	});

	function twoAgents() {
		const rig = createServiceRig();
		cleanups.push(rig.close);
		const ext = (name: string, harness: string) =>
			rig.attachExtension({ sessionId: `s_${name}`, name, harness }).agent;
		return {
			...rig,
			lead: ext("role-lead", "claude"),
			peer: ext("role-peer", "codex"),
		};
	}

	test("a post stores the structured blocks of the text that a hook changed", async () => {
		const { service, lead } = twoAgents();
		service.mailbox.addBeforeSendHook((ctx) => ({
			action: "modify",
			body: ctx.body.replaceAll("hunter2", "redacted"),
		}));
		const { roomMessage } = await service.rooms.post(lead, "blocks", {
			body: '```json#test-report@1\n{"status":"pass","summary":"hunter2"}\n```',
		});
		expect(roomMessage.blocks).toHaveLength(1);
		expect(JSON.stringify(roomMessage)).not.toContain("hunter2");
	});

	test("a member that is listed again keeps its role, and join can change it", async () => {
		const { service, store, lead, peer } = twoAgents();
		const member = `agent:${peer.id}`;
		const role = () => store.getRoomMember("roles", peer.id)?.role;
		await service.rooms.createOrUpdate(lead, { slug: "roles", kind: "swarm" });
		await service.rooms.join(lead, "roles", member, "verifier");
		await service.rooms.post(lead, "roles", { body: "Hi", members: [member] });
		expect(role()).toBe("verifier");
		await service.rooms.createOrUpdate(lead, {
			slug: "roles",
			members: [member],
		});
		await service.rooms.join(lead, "roles", member);
		expect(role()).toBe("verifier");
		await service.rooms.join(lead, "roles", member, "worker");
		expect(role()).toBe("worker");
	});

	test("an advisor request for an unknown agent fails and asks no other agent", async () => {
		const { service, lead, peer } = twoAgents();
		const ask = (p: { advisorId?: string; targetAgentId?: string }) =>
			service.rooms.startAdvisor(lead, { question: "Safe?", ...p });
		await expect(ask({ advisorId: "agent:nobody" })).rejects.toThrow(/nobody/);
		await expect(ask({ targetAgentId: "agent:nobody" })).rejects.toThrow(
			/nobody/,
		);
		expect(service.store.listRooms()).toHaveLength(0);
		const ok = await ask({ advisorId: `agent:${peer.id}` });
		expect(ok.room.members.map((m) => m.memberId)).toContain(peer.id);
	});

	test("a message hook runs once for a room, an operator reply and an agent", async () => {
		const { service, lead, peer } = twoAgents();
		const user = service.registry.user("op@example.com", "studio", true);
		await service.mailbox.send(user, {
			to: `agent:${lead.id}`,
			body: "Status?",
			priority: "normal",
			replyTo: null,
			expectReply: true,
		});
		const seen: string[] = [];
		service.mailbox.addBeforeSendHook((ctx) => {
			seen.push(ctx.kind);
			return { action: "modify", body: `${ctx.body}!` };
		});
		const send = async (to: string) =>
			(
				await service.mailbox.send(lead, {
					to,
					body: "Hi",
					priority: "normal",
					replyTo: null,
					expectReply: false,
				})
			).message.body;
		expect(await send("room:hooks")).toBe("Hi!");
		expect(await send("operator")).toBe("Hi!");
		expect(await send(`agent:${peer.id}`)).toBe("Hi!");
		expect(seen).toEqual(["room", "reply", "send"]);
	});

	test("two replies at the same time to one message store one reply", async () => {
		const { service, store, lead } = twoAgents();
		const user = service.registry.user("op@example.com", "studio", true);
		const { message } = await service.mailbox.send(user, {
			to: `agent:${lead.id}`,
			body: "Status?",
			priority: "normal",
			replyTo: null,
			expectReply: true,
		});
		service.mailbox.addBeforeSendHook(async () => {
			await Bun.sleep(5);
			return { action: "allow" };
		});
		const reply = () =>
			service.mailbox.reply(lead, message.id, "Done", "normal");
		const [a, b] = await Promise.all([reply(), reply()]);
		expect(store.repliesTo(message.id)).toHaveLength(1);
		expect(b.message.id).toBe(a.message.id);
	});

	test("room wait and read return the oldest unread messages of a long backlog", async () => {
		const { service, store, attachExtension, close } = createServiceRig();
		cleanups.push(close);
		const ext = (sessionId: string, name: string) =>
				attachExtension({ sessionId, name, cwd: process.cwd() }),
			coord = ext("s_log_coord", "log-coord"),
			reader = ext("s_log_reader", "log-reader"),
			post = (from: typeof coord, body: string) =>
				service.handle(from.caller, "send", { to: "room:backlog", body }),
			wait = async (p: Record<string, unknown>) =>
				(
					(await service.handle(reader.caller, "wait", {
						for: "room:backlog",
						timeoutSeconds: 1,
						...p,
					})) as { roomMessage?: { seq: number } }
				).roomMessage?.seq,
			readSeq = () =>
				store.getRoomMember("backlog", reader.agent.id)?.lastReadSeq;
		await post(coord, "first");
		await service.handle(coord.caller, "rooms.join", {
			slug: "backlog",
			member: `agent:${reader.agent.id}`,
		});
		for (let i = 2; i <= 25; i++) await post(reader, `own ${i}`);
		for (let i = 26; i <= 60; i++) await post(coord, `update ${i}`);

		expect([await wait({ sinceSeq: 1 }), readSeq()]).toEqual([26, 26]);
		expect([await wait({ afterNow: false }), readSeq()]).toEqual([27, 27]);
		const page = (await service.handle(reader.caller, "rooms.get", {
			slug: "backlog",
			sinceSeq: 27,
			limit: 5,
		})) as RoomDetail;
		expect(page.messages.map((m) => m.seq)).toEqual([28, 29, 30, 31, 32]);
		expect(readSeq()).toBe(32);
		expect(
			(
				(await service.handle(reader.caller, "rooms.get", {
					slug: "backlog",
					limit: 3,
					markRead: false,
				})) as RoomDetail
			).messages.map((m) => m.seq),
		).toEqual([58, 59, 60]);
	});

	test(
		"MCP room tools, wait after_now/since_seq/wake, and bare inbox",
		() =>
			withDaemon(async () => {
				const reg = (sessionId: string, name: string, harness: string) =>
						agentClient(registration({ sessionId, name, harness })),
					[coord, sleeper, newcomer] = await Promise.all([
						reg("rm-coord", "coord", "claude"),
						reg("rm-sleeper", "sleeper", "codex"),
						reg("rm-newcomer", "newcomer", "opencode"),
					]);
				cleanups.push(() => {
					coord.client.close();
					sleeper.client.close();
					newcomer.client.close();
				});
				const ct = toolsFor(coord.agent, (m, p) => coord.client.call(m, p)),
					st = toolsFor(sleeper.agent, (m, p) => sleeper.client.call(m, p)),
					nt = toolsFor(newcomer.agent, (m, p) => newcomer.client.call(m, p)),
					sendRes = await ct.get("send")!.handler(
						{
							to: "room:mcp-board",
							kind: "swarm",
							title: "MCP Swarm Board",
							goal: "Verify consolidated room tools",
							pinned: true,
							body: "CONTRACT v1: stale pin",
						} as never,
						undefined,
					);
				expect(sendRes.content[0]!.text).toContain("Posted #1");
				expect(
					(await nt.get("inbox")!.handler({} as never, undefined)).content[0]!
						.text,
				).toContain("CONTRACT v1: stale pin");

				let settledEarly = false;
				const waitFuture = st
					.get("wait")!
					.handler(
						{ for: "room:mcp-board", timeout_seconds: 10 } as never,
						undefined,
					)
					.then((res) => {
						settledEarly = true;
						return res;
					});
				await new Promise((r) => setTimeout(r, 80));
				expect(settledEarly).toBe(false);
				expect(
					(
						await ct.get("send")!.handler(
							{
								to: "room:mcp-board",
								body: "Live update #2",
								wake: true,
							} as never,
							undefined,
						)
					).content[0]!.text,
				).toContain("woke 1 waiting agent");
				expect((await waitFuture).content[0]!.text).toContain("Live update #2");
				expect(
					(
						await nt.get("wait")!.handler(
							{
								for: "room:mcp-board",
								since_seq: 0,
								timeout_seconds: 2,
							} as never,
							undefined,
						)
					).content[0]!.text,
				).toContain("CONTRACT v1: stale pin");
			}),
		20_000,
	);

	test("Committee, Advisor & HTTP /api/v1/rooms endpoints", async () => {
		const rig = await createHttpRig({ owner: OWNER, node: "studio" });
		cleanups.push(rig.close);
		const first = await rig.post("/rooms", {
			slug: "existing",
			title: "Restricted group",
			kind: "room",
			createOnly: true,
		});
		expect(first.status).toBe(200);
		const duplicate = await rig.post("/rooms", {
			slug: "existing",
			kind: "swarm",
			createOnly: true,
		});
		expect(duplicate.status).toBe(409);
		const claude = rig.attachExtension({
				sessionId: "s_claude",
				name: "claude-arch",
				harness: "claude",
				cwd: process.cwd(),
			}),
			codex = rig.attachExtension({
				sessionId: "s_codex",
				name: "codex-rev",
				harness: "codex",
				cwd: process.cwd(),
			}),
			commRes = await rig.post<{
				room: RoomSummary;
				roomMessage: { id: string; pinned: boolean };
			}>("/rooms/committee", {
				topic: "Choose SQLite WAL vs JSONL append log",
			}),
			advRes = await rig.post<{
				room: RoomSummary;
				receipts: Array<{ agentId: string }>;
			}>("/rooms/advisor", {
				question: "Is my lock ordering safe?",
				targetAgentId: `agent:${claude.agent.id}`,
			}),
			slug = encodeURIComponent(commRes.body.room.slug),
			postRes = await rig.post<{ roomMessage: { id: string } }>(
				`/rooms/${slug}/messages`,
				{ body: `@${claude.agent.name} summarize` },
			),
			pinRes = await rig.post(
				`/rooms/${slug}/messages/${postRes.body.roomMessage.id}/pin`,
				{ pinned: true },
			),
			detail = (await rig.json<RoomDetail>(`/rooms/${slug}`)).body,
			archRes = await rig.post(`/rooms/${slug}/archive`, { archived: true });
		expect([
			commRes.status,
			commRes.body.room.kind,
			commRes.body.roomMessage.pinned,
			advRes.status,
			advRes.body.receipts.map((r) => r.agentId),
			postRes.status,
			pinRes.status,
			detail.messages.length,
			detail.pinned.length,
			archRes.status,
			(
				await rig.json<{ items: RoomSummary[] }>("/rooms?archived=1")
			).body.items.some((r) => r.slug === commRes.body.room.slug && r.archived),
		]).toEqual([
			200,
			"committee",
			true,
			200,
			[codex.agent.id],
			200,
			200,
			2,
			2,
			200,
			true,
		]);
	});
});
