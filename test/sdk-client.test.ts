import { afterEach, describe, expect, spyOn, test } from "bun:test";
import { dirname } from "node:path";
import { DaemonClient } from "../src/client.ts";
import { ensureDir, isPipe, socketPathFor } from "../src/paths.ts";
import { fail, failActionable } from "../src/rpc.ts";
import { connectPulsar, PulsarClient } from "../src/sdk.ts";
import { SendBody } from "../src/transport/http-schemas.ts";
import { SocketTransport } from "../src/transport/socket.ts";
import { registration, until } from "./helpers.ts";
import { createHttpRig, createServiceRig } from "./http-harness.ts";

describe("pulsar/client SDK", () => {
	const cleanups: Array<() => Promise<void> | void> = [];
	afterEach(async () => {
		for (const fn of cleanups.splice(0).reverse()) await fn();
	});

	test("a socket error keeps its reason, next steps and data", async () => {
		const rig = createServiceRig({ prefix: "sdk-error", tempDir: true });
		const sockPath = socketPathFor(rig.dir!);
		if (!isPipe(sockPath)) await ensureDir(dirname(sockPath));
		const sock = new SocketTransport(rig.service, sockPath);
		await sock.listen();
		cleanups.push(async () => {
			await sock.close();
			rig.close();
		});
		const client = new DaemonClient();
		await client.connect(false, sockPath);
		cleanups.push(() => client.close());
		const handle = spyOn(rig.service, "handle");
		cleanups.push(() => handle.mockRestore());
		handle.mockImplementationOnce(() =>
			failActionable("conflict", "claim_lost", "Claim epoch mismatch", [
				"pulsar lane list",
			]),
		);
		const lost = await client.call("lanes.heartbeat").catch((e) => e);
		expect(lost).toMatchObject({
			code: "conflict",
			message: "Claim epoch mismatch",
			reason: "claim_lost",
			next: ["pulsar lane list"],
			data: { reason: "claim_lost" },
		});
		handle.mockImplementationOnce(() => fail("not_found", "no lane"));
		const plain = await client.call("lanes.get").catch((e) => e);
		expect(plain).toMatchObject({ code: "not_found", data: undefined });
	});

	test("RPC mode exercises agents, rooms, lanes, and guardrails", async () => {
		const rig = createServiceRig({
			prefix: "sdk-rpc",
			tempDir: true,
			machine: "sdk-box",
		});
		const sockPath = socketPathFor(rig.dir!);
		if (!isPipe(sockPath)) await ensureDir(dirname(sockPath));
		const sock = new SocketTransport(rig.service, sockPath);
		await sock.listen();
		cleanups.push(async () => {
			await sock.close();
			rig.close();
		});
		const ac = new AbortController();
		const caller = {
			principal: { kind: "terminal" as const },
			closed: ac.signal,
			emit: () => {},
		};
		rig.service.attach(caller);
		rig.service.registerAgent(
			caller,
			registration({ sessionId: "sdk-a", name: "alpha" }),
		);
		cleanups.push(() => ac.abort());

		const client = await connectPulsar({
			socketPath: sockPath,
			autoStart: false,
		});
		cleanups.push(() => client.close());
		expect(
			((await client.listAgents()) as { name: string }[]).some(
				(a) => a.name === "alpha",
			),
		).toBe(true);
		expect(
			(
				await client.send({
					to: "agent:alpha",
					body: "Hello SDK",
					priority: "normal",
				})
			).message?.body,
		).toBe("Hello SDK");
		expect(
			(
				await client.createRoom({
					slug: "sdk-room",
					title: "SDK Room",
					kind: "room",
				})
			).room.slug,
		).toBe("sdk-room");
		expect(
			(await client.postRoom("sdk-room", { body: "Room sync" })).message.body,
		).toBe("Room sync");
		expect(
			(await client.listRooms()).items.some((r) => r.slug === "sdk-room"),
		).toBe(true);
		expect(
			(
				await client.createLane({
					slug: "sdk-lane",
					title: "SDK Lane",
					tasks: [{ title: "Ship SDK", priority: 10 }],
				})
			).lane.slug,
		).toBe("sdk-lane");
		expect((await client.claimLaneTask("sdk-lane")).task?.title).toBe(
			"Ship SDK",
		);
		const added = await client.addGuardrail({
			pattern: "rm -rf /",
			match: "contains",
			action: "deny",
			reason: "Root wipe blocked",
		});
		expect(added.rule.pattern).toBe("rm -rf /");
		expect(
			(await client.listGuardrails()).rules.some((r) => r.id === added.rule.id),
		).toBe(true);
		expect((await client.removeGuardrail(added.rule.id)).removed).toBe(true);
	});

	test("HTTP mode queries API and receives live SSE events", async () => {
		const rig = await createHttpRig({
			prefix: "sdk-http",
			tempDir: true,
			machine: "http-sdk-box",
			node: "http-sdk-box",
		});
		cleanups.push(rig.close);
		const { agent } = rig.attachExtension({
			sessionId: "sdk-h1",
			name: "http-worker",
		});
		const client = new PulsarClient({ baseUrl: rig.http.url });
		expect((await client.hello()).machine).toBe("http-sdk-box");
		const page = await client.listAgents();
		expect("items" in page && page.items.some((a) => a.id === agent.id)).toBe(
			true,
		);
		const events: Array<{ event: string; data: unknown }> = [];
		cleanups.push(await client.subscribe((ev) => events.push(ev)));
		await until(() => events.some((e) => e.event === "ready"), 3000);
		expect(Array.isArray((await client.listHitl()).items)).toBe(true);
		expect(Array.isArray((await client.listGuardrails()).rules)).toBe(true);
	});

	async function socketRig(prefix: string) {
		const rig = createServiceRig({ prefix, tempDir: true });
		const sockPath = socketPathFor(rig.dir!);
		if (!isPipe(sockPath)) await ensureDir(dirname(sockPath));
		let sock = new SocketTransport(rig.service, sockPath);
		await sock.listen();
		cleanups.push(async () => {
			await sock.close();
			rig.close();
		});
		const client = new PulsarClient({ socketPath: sockPath, autoStart: false });
		cleanups.push(() => client.close());
		return {
			rig,
			client,
			restart: async () => {
				await sock.close();
				sock = new SocketTransport(rig.service, sockPath);
				await sock.listen();
			},
		};
	}

	test("parallel first calls share one connection, and close() stops a pending one", async () => {
		const { rig, client } = await socketRig("sdk-parallel");
		const attach = spyOn(rig.service, "attach");
		cleanups.push(() => attach.mockRestore());
		await Promise.all([client.listAgents(), client.listRooms()]);
		expect(attach).toHaveBeenCalledTimes(1);
		client.close();
		const late = client.connect();
		client.close();
		await expect(late).rejects.toThrow("closed");
		await until(() =>
			attach.mock.calls.every(([caller]) => caller.closed.aborted),
		);
	});

	test("a socket subscription continues after the daemon restarts", async () => {
		const { rig, client, restart } = await socketRig("sdk-resume");
		const seen: string[] = [];
		const off = await client.subscribe((e) => seen.push(e.event));
		await client.subscribe(() => {});
		const emit = () =>
			rig.service.events.emit("agent", {
				action: "update",
				agent: { id: "x" },
			} as never);
		emit();
		await until(() => seen.length === 1);
		await restart();
		await until(() => {
			emit();
			return seen.length > 1;
		});
		await Bun.sleep(30);
		const count = seen.length;
		emit();
		await until(() => seen.length > count);
		await Bun.sleep(30);
		expect(seen.length).toBe(count + 1);
		off();
		emit();
		await Bun.sleep(30);
		expect(seen.length).toBe(count + 1);
	});

	test("room results have the fields that their types promise", async () => {
		const { client } = await socketRig("sdk-rooms");
		const http = await createHttpRig({ prefix: "sdk-rooms-http" });
		cleanups.push(http.close);
		for (const c of [client, new PulsarClient({ baseUrl: http.http.url })]) {
			const created = await c.createRoom({ slug: "typed" });
			expect(created.room.slug).toBe("typed");
			expect([created.messages, created.pinned]).toEqual([[], []]);
			const posted = await c.postRoom("typed", { body: "hi" });
			expect(posted.room).toMatchObject({ slug: "typed", messageCount: 1 });
			expect(posted.message).toMatchObject({
				body: "hi",
				roomSlug: "typed",
				seq: 1,
				pinned: false,
			});
		}
	});

	test("HTTP mode finds an old HITL request and honours the list limit", async () => {
		const rig = await createHttpRig({ prefix: "sdk-hitl" });
		cleanups.push(rig.close);
		for (let i = 0; i < 102; i++)
			rig.service.store.createHitlRequest({
				id: `h${i}`,
				messageId: `m${i}`,
				agentId: "a",
				agentName: "a",
				kind: "choices",
				title: null,
				body: "?",
				payload: { kind: "choices", options: [{ id: "y", label: "Yes" }] },
				createdAt: i + 1,
			} as never);
		const client = new PulsarClient({ baseUrl: rig.http.url });
		expect((await client.getHitl("h0")).request.id).toBe("h0");
		expect((await client.listHitl({ limit: 2 })).items).toHaveLength(2);
		await expect(client.getHitl("none")).rejects.toMatchObject({
			status: 404,
			code: "not_found",
		});
	});

	test("HTTP mode sends only what /agents and /send accept", async () => {
		const rig = await createHttpRig({
			prefix: "sdk-http-strict",
			tempDir: true,
			machine: "http-sdk-box",
			node: "http-sdk-box",
		});
		cleanups.push(rig.close);
		const { agent } = rig.attachExtension({
			sessionId: "sdk-h2",
			name: "http-strict",
		});
		const sent: unknown[] = [];
		const client = new PulsarClient({
			baseUrl: rig.http.url,
			fetch: ((url: string, init?: RequestInit) => {
				if (String(url).endsWith("/send"))
					sent.push(JSON.parse(String(init?.body)));
				return fetch(url, init);
			}) as typeof fetch,
		});
		const page = await client.listAgents({ includeGone: true });
		expect("items" in page && page.items.some((a) => a.id === agent.id)).toBe(
			true,
		);
		const r = await client.send({
			to: `agent:${agent.id}`,
			body: "hello over http",
			title: "socket only",
			goal: null,
			kind: "room",
			members: ["agent:x"],
			pinned: true,
			payload: { kind: "confirm" } as never,
		});
		expect(r.message?.body).toBe("hello over http");
		expect(sent).toHaveLength(1);
		expect(SendBody.safeParse(sent[0]).success).toBe(true);
		expect(sent[0]).toEqual({
			to: `agent:${agent.id}`,
			body: "hello over http",
			priority: "normal",
			expectReply: false,
		});
	});
});
