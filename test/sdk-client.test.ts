import { afterEach, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { StaticIdentity } from "../src/http/identity.ts";
import { connectPulsar, PulsarClient } from "../src/sdk.ts";
import type { Caller } from "../src/service/caller.ts";
import { PulsarService } from "../src/service/index.ts";
import { Store } from "../src/store.ts";
import { HttpTransport } from "../src/transport/http.ts";
import { SocketTransport } from "../src/transport/socket.ts";
import { registration, until } from "./helpers.ts";

const OWNER = "me@example.com";

function dummyCaller(): { caller: Caller; abort: AbortController } {
	const abort = new AbortController();
	const caller: Caller = {
		principal: { kind: "terminal" },
		closed: abort.signal,
		emit: () => {},
	};
	return { caller, abort };
}

describe("M8 pulsar/client SDK", () => {
	const cleanups: Array<() => Promise<void> | void> = [];
	const dirs: string[] = [];

	afterEach(async () => {
		for (const fn of cleanups.splice(0).reverse()) await fn();
		for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
	});

	test("RPC mode connects to local SocketTransport and exercises agents, rooms, lanes, and guardrails", async () => {
		const sockDir = mkdtempSync(join("/tmp", "psdk-"));
		dirs.push(sockDir);
		const storeDir = mkdtempSync(join(tmpdir(), "pulsar-sdk-rpc-"));
		dirs.push(storeDir);

		const store = new Store(join(storeDir, "pulsar.db"));
		const service = new PulsarService({
			store,
			scan: false,
			machine: "sdk-box",
		});
		const sockPath = join(sockDir, "d.sock");
		const sock = new SocketTransport(service, sockPath);
		await sock.listen();
		cleanups.push(async () => {
			await sock.close();
			await service.stop();
			store.close();
		});

		const { caller, abort } = dummyCaller();
		service.attach(caller);
		service.registerAgent(
			caller,
			registration({ sessionId: "sdk-a", name: "alpha" }),
		);
		cleanups.push(() => abort.abort());

		const client = await connectPulsar({
			socketPath: sockPath,
			autoStart: false,
		});
		cleanups.push(() => client.close());

		const agents = await client.listAgents();
		expect(Array.isArray(agents)).toBe(true);
		expect((agents as { name: string }[]).some((a) => a.name === "alpha")).toBe(
			true,
		);

		const sent = await client.send({
			to: "agent:alpha",
			body: "Hello from SDK RPC",
			priority: "normal",
		});
		expect(sent.message?.body).toBe("Hello from SDK RPC");

		const createdRoom = await client.createRoom({
			slug: "sdk-room",
			title: "SDK Room",
			kind: "room",
		});
		expect(createdRoom.room.slug).toBe("sdk-room");
		const posted = await client.postRoom("sdk-room", {
			body: "Room sync via SDK",
		});
		expect(posted.message.body).toBe("Room sync via SDK");
		const rooms = await client.listRooms();
		expect(rooms.items.some((r) => r.slug === "sdk-room")).toBe(true);

		const lane = await client.createLane({
			slug: "sdk-lane",
			title: "SDK Lane",
			tasks: [{ title: "Ship SDK", priority: 10 }],
		});
		expect(lane.lane.slug).toBe("sdk-lane");
		const claimed = await client.claimLaneTask("sdk-lane");
		expect(claimed.task?.title).toBe("Ship SDK");

		const added = await client.addGuardrail({
			pattern: "rm -rf /",
			match: "contains",
			action: "deny",
			reason: "Root wipe blocked",
		});
		expect(added.rule.pattern).toBe("rm -rf /");
		const guardrails = await client.listGuardrails();
		expect(guardrails.rules.some((r) => r.id === added.rule.id)).toBe(true);
		const removed = await client.removeGuardrail(added.rule.id);
		expect(removed.removed).toBe(true);
	});

	test("HTTP mode queries HTTP API and receives live SSE events", async () => {
		const dir = mkdtempSync(join(tmpdir(), "pulsar-sdk-http-"));
		dirs.push(dir);
		const store = new Store(join(dir, "pulsar.db"));
		const service = new PulsarService({
			store,
			scan: false,
			machine: "http-sdk-box",
		});
		const { caller, abort } = dummyCaller();
		service.attach(caller);
		const agent = service.registerAgent(
			caller,
			registration({ sessionId: "sdk-h1", name: "http-worker" }),
		);
		cleanups.push(() => abort.abort());

		const http = new HttpTransport(service, {
			identity: new StaticIdentity(OWNER, "http-sdk-box"),
			owner: OWNER,
			hosts: ["127.0.0.1"],
			port: 0,
			webRoot: null,
		});
		await http.listen();
		cleanups.push(async () => {
			await http.close();
			await service.stop();
			store.close();
		});

		const client = new PulsarClient({ baseUrl: http.url });
		const hello = await client.hello();
		expect(hello.machine).toBe("http-sdk-box");

		const page = await client.listAgents();
		expect("items" in page).toBe(true);
		if ("items" in page) {
			expect(page.items.some((a) => a.id === agent.id)).toBe(true);
		}

		const events: Array<{ event: string; data: unknown }> = [];
		const unsub = await client.subscribe((ev) => events.push(ev));
		cleanups.push(unsub);

		await until(() => events.some((e) => e.event === "ready"), 3000);

		const hitl = await client.listHitl();
		expect(Array.isArray(hitl.items)).toBe(true);
		const guardrails = await client.listGuardrails();
		expect(Array.isArray(guardrails.rules)).toBe(true);
	});
});
