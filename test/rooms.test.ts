import { afterEach, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { StaticIdentity } from "../src/http/identity.ts";
import type { RoomDetail, RoomSummary } from "../src/http/wire.ts";
import type { Tool } from "../src/mcp-server.ts";
import { registerPulsarTools } from "../src/mcp-tools.ts";
import type { Caller } from "../src/service/caller.ts";
import { PulsarService } from "../src/service/index.ts";
import { extractMentions } from "../src/service/rooms.ts";
import { SCHEMA_VERSION, Store } from "../src/store.ts";
import { HttpTransport } from "../src/transport/http.ts";
import { agentClient, registration, startDaemon } from "./helpers.ts";

const OWNER = "me@example.com";

function registerLiveAgent(
	service: PulsarService,
	opts: { sessionId: string; name: string; harness?: string; cwd?: string },
) {
	const ctrl = new AbortController();
	const received: Array<{ event: string; data: unknown }> = [];
	const caller: Caller = {
		principal: { kind: "terminal" },
		closed: ctrl.signal,
		emit: (event, data) => {
			received.push({ event, data });
		},
	};
	service.attach(caller);
	const agent = service.registerAgent(
		caller,
		registration({
			sessionId: opts.sessionId,
			name: opts.name,
			harness: opts.harness ?? "claude",
			cwd: opts.cwd ?? process.cwd(),
		}),
	);
	return {
		caller,
		agent,
		received,
		close: () => ctrl.abort(),
	};
}

describe("Bus rooms, swarm boards, committee & advisor", () => {
	const dirs: string[] = [];
	const cleanups: Array<() => Promise<void> | void> = [];

	afterEach(async () => {
		for (const fn of cleanups.splice(0)) await fn();
		for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
	});

	test("Migration 33 creates room tables idempotently and enforces schema version", () => {
		const dir = mkdtempSync(join(tmpdir(), "pulsar-rooms-db-"));
		dirs.push(dir);
		const dbPath = join(dir, "state.db");
		expect(SCHEMA_VERSION).toBeGreaterThanOrEqual(33);

		const s1 = new Store(dbPath);
		s1.upsertRoom({
			slug: "ops-release",
			title: "Release Ops",
			goal: "Ship v3 cleanly",
			kind: "room",
			createdBy: "claude:1",
			createdByName: "coord",
		});
		const msg = s1.appendRoomMessage({
			id: "rm_1",
			roomSlug: "ops-release",
			fromId: "claude:1",
			fromName: "coord",
			body: "Hello @alice and @bob@api!",
			mentions: ["alice", "bob@api"],
			pinned: true,
		});
		expect(msg.seq).toBe(1);
		s1.close();

		const s2 = new Store(dbPath);
		expect(s2.version()).toBe(SCHEMA_VERSION);
		expect(s2.getRoom("ops-release")?.goal).toBe("Ship v3 cleanly");
		expect(s2.listRoomMessages("ops-release").length).toBe(1);
		s2.close();
	});

	test("extractMentions handles punctuation, @all, and agent@project forms", () => {
		expect(
			extractMentions(
				"Hey @codex@api, please check with (@reviewer) and @all.",
			),
		).toEqual(["codex@api", "reviewer", "all"]);
	});

	test("swarm boards keep unmentioned posts silent and wake only mentioned agents or @all", async () => {
		const store = new Store(":memory:");
		const service = new PulsarService({
			store,
			scan: false,
			machine: "studio",
		});
		cleanups.push(() => {
			service.stop();
			store.close();
		});

		const coord = registerLiveAgent(service, {
			sessionId: "s_coord",
			name: "coord",
			harness: "claude",
		});
		const workerA = registerLiveAgent(service, {
			sessionId: "s_wa",
			name: "worker-a",
			harness: "codex",
		});
		const workerB = registerLiveAgent(service, {
			sessionId: "s_wb",
			name: "worker-b",
			harness: "claude",
		});

		const roomEvents: Array<{ slug: string; action: string; seq?: number }> =
			[];
		const off = service.events.on("room", (e) => {
			roomEvents.push({ slug: e.slug, action: e.action, seq: e.seq });
		});
		cleanups.push(off);

		// 1. Auto-create swarm room with an unmentioned silent status post.
		const silentPost = (await service.handle(coord.caller, "send", {
			to: "room:swarm-auth",
			body: "Initial board created; tasks queued.",
			title: "Auth Swarm",
			goal: "Migrate session store to SQLite",
			kind: "swarm",
			members: [`agent:${workerA.agent.id}`, `agent:${workerB.agent.id}`],
			pinned: true,
		})) as {
			roomMessage: { seq: number; pinned: boolean };
			receipts: unknown[];
		};
		expect(silentPost.roomMessage.seq).toBe(1);
		expect(silentPost.roomMessage.pinned).toBe(true);
		expect(silentPost.receipts).toHaveLength(0);
		expect(workerA.received.filter((r) => r.event === "message")).toHaveLength(
			0,
		);
		expect(workerB.received.filter((r) => r.event === "message")).toHaveLength(
			0,
		);

		// 2. Targeted @worker-a mention wakes ONLY worker-a.
		const targeted = (await service.handle(coord.caller, "send", {
			to: "room:swarm-auth",
			body: "@worker-a please claim token validation.",
		})) as { receipts: Array<{ agentId: string }> };
		expect(targeted.receipts.map((r) => r.agentId)).toEqual([workerA.agent.id]);
		expect(workerB.received.filter((r) => r.event === "message")).toHaveLength(
			0,
		);

		// 3. @all wakes both workers (excluding sender coord).
		const broadcast = (await service.handle(coord.caller, "send", {
			to: "room:swarm-auth",
			body: "@all status check in 5m.",
		})) as { receipts: Array<{ agentId: string }> };
		expect(new Set(broadcast.receipts.map((r) => r.agentId))).toEqual(
			new Set([workerA.agent.id, workerB.agent.id]),
		);

		// 4. Inspect room returns overview + pinned briefs.
		const inspected = (await service.handle(coord.caller, "agents.inspect", {
			agent: "room:swarm-auth",
		})) as { text: string };
		expect(inspected.text).toContain("room:swarm-auth");
		expect(inspected.text).toContain("Migrate session store to SQLite");
		expect(inspected.text).toContain("[pinned]");
		expect(
			roomEvents.some((e) => e.slug === "swarm-auth" && e.action === "created"),
		).toBe(true);
	});

	test("wait for=room:<slug> unblocks immediately on unread or asynchronously on new post", async () => {
		const store = new Store(":memory:");
		const service = new PulsarService({
			store,
			scan: false,
			machine: "studio",
		});
		cleanups.push(() => {
			service.stop();
			store.close();
		});

		const a = registerLiveAgent(service, { sessionId: "s_a", name: "alpha" });
		const b = registerLiveAgent(service, { sessionId: "s_b", name: "beta" });

		await service.handle(a.caller, "rooms.create", {
			slug: "design-sync",
			title: "Design Sync",
			members: [`agent:${a.agent.id}`, `agent:${b.agent.id}`],
		});

		const waiting = service.handle(b.caller, "wait", {
			for: "room:design-sync",
			timeoutSeconds: 10,
		});
		await new Promise((r) => setTimeout(r, 20));
		await service.handle(a.caller, "send", {
			to: "room:design-sync",
			body: "Ready for review!",
			priority: "fyi",
		});

		const answer = (await waiting) as {
			event: string;
			room: string;
			roomMessage: { seq: number; body: string };
		};
		expect(answer.event).toBe("room");
		expect(answer.room).toBe("room:design-sync");
		expect(answer.roomMessage.seq).toBe(1);
		expect(answer.roomMessage.body).toBe("Ready for review!");
	});

	test("MCP tools expose rooms through existing consolidated tools (no new tool names)", async () => {
		const { daemon, cleanup } = await startDaemon();
		cleanups.push(async () => {
			await daemon.stop();
			cleanup();
		});
		const c1 = await agentClient(
			registration({
				sessionId: "mcp-r1",
				name: "coord-mcp",
				harness: "claude",
			}),
		);
		const c2 = await agentClient(
			registration({
				sessionId: "mcp-r2",
				name: "worker-mcp",
				harness: "codex",
			}),
		);
		cleanups.push(() => {
			c1.client.close();
			c2.client.close();
		});

		const tools = new Map<string, Tool>();
		registerPulsarTools(
			(t) => tools.set(t.name, t),
			async () => ({
				me: c1.agent,
				call: (m, p) => c1.client.call(m, p),
			}),
		);
		// Expose expected consolidated tool set cleanly.
		const visible = [...tools.values()]
			.filter((t) => !t.hidden)
			.map((t) => t.name);
		expect(visible.sort()).toEqual([
			"inbox",
			"inspect_agent",
			"lane",
			"list_agents",
			"manage_agent",
			"respond",
			"schedule",
			"send",
			"set_identity",
			"wait",
		]);

		const sendRes = await tools.get("send")!.handler(
			{
				to: "room:mcp-board",
				kind: "swarm",
				title: "MCP Swarm Board",
				goal: "Verify consolidated room tools",
				members: [`agent:${c2.agent.id}`],
				pinned: true,
				body: `@${c2.agent.name} check MCP board`,
			} as never,
			undefined,
		);
		expect(sendRes.content[0]!.text).toContain("Posted #1");
		expect(sendRes.content[0]!.text).toContain("room:mcp-board");

		const listRes = await tools
			.get("list_agents")!
			.handler({ view: "rooms" } as never, undefined);
		expect(listRes.content[0]!.text).toContain("room:mcp-board");

		const inspectRes = await tools
			.get("inspect_agent")!
			.handler({ target: "room:mcp-board" } as never, undefined);
		expect(inspectRes.content[0]!.text).toContain(
			"Verify consolidated room tools",
		);

		const inboxRes = await tools
			.get("inbox")!
			.handler({ target: "room:mcp-board" } as never, undefined);
		expect(inboxRes.content[0]!.text).toContain("check MCP board");
	});

	test("Committee, Advisor, and HTTP /api/v1/rooms endpoints work end to end", async () => {
		const store = new Store(":memory:");
		const service = new PulsarService({
			store,
			scan: false,
			machine: "studio",
		});
		const transport = new HttpTransport(service, {
			identity: new StaticIdentity(OWNER, "studio"),
			owner: OWNER,
			hosts: ["127.0.0.1"],
			port: 0,
			webRoot: null,
		});
		await transport.listen();
		const baseUrl = `http://127.0.0.1:${transport.port}`;
		cleanups.push(async () => {
			await transport.close();
			service.stop();
			store.close();
		});

		const headers = {
			Origin: baseUrl,
			"Content-Type": "application/json",
			"X-Pulsar": "1",
		};
		const claude = registerLiveAgent(service, {
			sessionId: "s_claude",
			name: "claude-arch",
			harness: "claude",
		});
		const codex = registerLiveAgent(service, {
			sessionId: "s_codex",
			name: "codex-rev",
			harness: "codex",
		});

		// Hello features include "rooms"
		const helloRes = await fetch(`${baseUrl}/api/v1/hello`, { headers });
		const helloJson = (await helloRes.json()) as { features: string[] };
		expect(helloJson.features).toContain("rooms");

		// Start Committee debate (contrasting harnesses auto-selected)
		const commRes = await fetch(`${baseUrl}/api/v1/rooms/committee`, {
			method: "POST",
			headers,
			body: JSON.stringify({
				topic: "Choose SQLite WAL vs JSONL append log for audit trail",
			}),
		});
		expect(commRes.status).toBe(200);
		const comm = (await commRes.json()) as {
			room: RoomSummary;
			roomMessage: { id: string; pinned: boolean };
		};
		expect(comm.room.kind).toBe("committee");
		expect(comm.room.slug).toStartWith("committee-");
		expect(comm.roomMessage.pinned).toBe(true);
		expect(comm.room.members.some((m) => m.memberId === claude.agent.id)).toBe(
			true,
		);
		expect(comm.room.members.some((m) => m.memberId === codex.agent.id)).toBe(
			true,
		);

		// Start Advisor room for claude -> prefers contrasting harness (codex)
		const advRes = await fetch(`${baseUrl}/api/v1/rooms/advisor`, {
			method: "POST",
			headers,
			body: JSON.stringify({
				question: "Is my lock ordering safe?",
				targetAgentId: `agent:${claude.agent.id}`,
			}),
		});
		expect(advRes.status).toBe(200);
		const adv = (await advRes.json()) as {
			room: RoomSummary;
			receipts: Array<{ agentId: string }>;
		};
		expect(adv.room.slug).toStartWith("advisor-");
		expect(adv.receipts.map((r) => r.agentId)).toEqual([codex.agent.id]);

		// Create/post/pin/member/archive lifecycle over HTTP
		const postRes = await fetch(
			`${baseUrl}/api/v1/rooms/${encodeURIComponent(comm.room.slug)}/messages`,
			{
				method: "POST",
				headers,
				body: JSON.stringify({
					body: `@${claude.agent.name} please summarize benchmark numbers`,
				}),
			},
		);
		expect(postRes.status).toBe(200);
		const posted = (await postRes.json()) as { roomMessage: { id: string } };

		const pinRes = await fetch(
			`${baseUrl}/api/v1/rooms/${encodeURIComponent(comm.room.slug)}/messages/${posted.roomMessage.id}/pin`,
			{
				method: "POST",
				headers,
				body: JSON.stringify({ pinned: true }),
			},
		);
		expect(pinRes.status).toBe(200);

		const detailRes = await fetch(
			`${baseUrl}/api/v1/rooms/${encodeURIComponent(comm.room.slug)}`,
			{ headers },
		);
		const detail = (await detailRes.json()) as RoomDetail;
		expect(detail.messages.length).toBe(2);
		expect(detail.pinned.length).toBe(2);

		const archRes = await fetch(
			`${baseUrl}/api/v1/rooms/${encodeURIComponent(comm.room.slug)}/archive`,
			{
				method: "POST",
				headers,
				body: JSON.stringify({ archived: true }),
			},
		);
		expect(archRes.status).toBe(200);

		const listActive = (await (
			await fetch(`${baseUrl}/api/v1/rooms`, { headers })
		).json()) as { items: RoomSummary[] };
		expect(listActive.items.some((r) => r.slug === comm.room.slug)).toBe(false);

		const listAll = (await (
			await fetch(`${baseUrl}/api/v1/rooms?archived=1`, { headers })
		).json()) as { items: RoomSummary[] };
		expect(
			listAll.items.some((r) => r.slug === comm.room.slug && r.archived),
		).toBe(true);
	});

	test("room wait defaults to after_now=true, supports since_seq and wake=true, and bare inbox summarizes rooms", async () => {
		const { daemon, cleanup } = await startDaemon();
		cleanups.push(async () => {
			await daemon.stop();
			cleanup();
		});

		const coord = await agentClient(
			registration({ sessionId: "rm-coord", name: "coord", harness: "claude" }),
		);
		const sleeper = await agentClient(
			registration({
				sessionId: "rm-sleeper",
				name: "sleeper",
				harness: "codex",
			}),
		);
		const newcomer = await agentClient(
			registration({
				sessionId: "rm-newcomer",
				name: "newcomer",
				harness: "opencode",
			}),
		);
		cleanups.push(() => {
			coord.client.close();
			sleeper.client.close();
			newcomer.client.close();
		});

		const toolsFor = (c: typeof coord) => {
			const tools = new Map<string, Tool>();
			registerPulsarTools(
				(t) => tools.set(t.name, t),
				async () => ({
					me: c.agent,
					call: (m, p) => c.client.call(m, p),
				}),
			);
			return tools;
		};
		const coordTools = toolsFor(coord);
		const sleeperTools = toolsFor(sleeper);
		const newcomerTools = toolsFor(newcomer);

		// Post stale pinned contract BEFORE wait starts
		const pinRes = await coordTools.get("send")!.handler(
			{
				to: "room:wave0-board",
				kind: "swarm",
				title: "Wave 0 Board",
				pinned: true,
				body: "CONTRACT v1: stale historical pin",
			} as never,
			undefined,
		);
		expect(pinRes.content[0]!.text).toContain("Posted #1");

		// Bare inbox() includes room pinned contract summary even with zero direct DMs
		const newcomerInbox = await newcomerTools
			.get("inbox")!
			.handler({} as never, undefined);
		const inboxText = newcomerInbox.content[0]!.text;
		expect(inboxText).toContain("Rooms with updates/pins:");
		expect(inboxText).toContain("room:wave0-board");
		expect(inboxText).toContain("1 pinned");
		expect(inboxText).toContain("CONTRACT v1: stale historical pin");

		// Default wait(for="room:...") ignores pre-existing message #1 and blocks for future post #2
		let settledEarly = false;
		const waitFuture = sleeperTools
			.get("wait")!
			.handler(
				{ for: "room:wave0-board", timeout_seconds: 10 } as never,
				undefined,
			)
			.then((res) => {
				settledEarly = true;
				return res;
			});
		await new Promise((r) => setTimeout(r, 80));
		expect(settledEarly).toBe(false);

		// Post #2 with wake=true -> reports waking waiting agent and resolves waitFuture with #2
		const livePost = await coordTools.get("send")!.handler(
			{
				to: "room:wave0-board",
				body: "Live update #2",
				wake: true,
			} as never,
			undefined,
		);
		expect(livePost.content[0]!.text).toContain("woke 1 waiting agent");

		const waited = await waitFuture;
		expect(waited.content[0]!.text).toContain("#2");
		expect(waited.content[0]!.text).toContain("Live update #2");

		// Explicit since_seq=0 still returns unread history #1 immediately
		const replay = await newcomerTools.get("wait")!.handler(
			{
				for: "room:wave0-board",
				since_seq: 0,
				timeout_seconds: 2,
			} as never,
			undefined,
		);
		expect(replay.content[0]!.text).toContain(
			"CONTRACT v1: stale historical pin",
		);
	}, 20_000);
});
