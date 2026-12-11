import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import type { Caller, Principal, PulsarService } from "../src/service/index.ts";
import { LIMITS } from "../src/service/limits.ts";
import { MemoryPasskeyStore, Passkeys } from "../src/service/passkeys.ts";
import {
	DEVICE_SESSION_MS,
	PULSAR_NODE_SESSION_MS,
	UserSessions,
} from "../src/service/user-sessions.ts";
import type { Store } from "../src/store.ts";
import type { Message, Registration } from "../src/types.ts";
import { registration } from "./helpers.ts";
import { attachExtension, createServiceRig } from "./http-harness.ts";
import { SoftAuthenticator } from "./webauthn.ts";

let rig: ReturnType<typeof createServiceRig>,
	store: Store,
	service: PulsarService;

function caller(principal: Principal = { kind: "terminal" }) {
	const ac = new AbortController(),
		events: Array<{ event: string; data: unknown }> = [],
		c: Caller = {
			principal,
			closed: ac.signal,
			emit: (event, data) => events.push({ event, data }),
		};
	service.attach(c);
	return { c, events };
}
const agent = (reg: Partial<Registration> & { name: string }) =>
	attachExtension(service, { role: reg.role ?? "mcp", ...reg });
const send = (c: Caller, to: string, body: string) =>
	service.handle(c, "send", { to, body }) as Promise<{ message: Message }>;

beforeEach(() => {
	rig = createServiceRig({ machine: "t" });
	store = rig.store;
	service = rig.service;
});
afterEach(() => rig.close());

describe("security", () => {
	test("tail, history & localShared isolate callers and hide personal origins", async () => {
		const a = agent({ name: "alice" }),
			b = agent({ name: "bob" });
		agent({ name: "carol" });
		const op = caller();
		await service.handle(a.caller, "tail", {});
		await service.handle(op.c, "tail", {});
		const theirs = await send(
				b.caller,
				"agent:carol",
				"secret between bob and carol",
			),
			mine = await send(b.caller, "agent:alice", "hi alice"),
			bodies = (evs: typeof a.events) =>
				evs
					.map((e) => e.data as { message?: Message; recipients?: string[] })
					.filter((d) => d?.recipients && d.message)
					.map((d) => d.message!.body);
		expect([bodies(a.events), bodies(op.events)]).toEqual([
			["hi alice"],
			["secret between bob and carol", "hi alice"],
		]);
		await expect(
			service.handle(a.caller, "history", { messageId: theirs.message.id }),
		).rejects.toMatchObject({ code: "not_found" });
		expect(
			(
				(await service.handle(a.caller, "history", {
					messageId: mine.message.id,
				})) as { messages: Message[] }
			).messages.map((m) => m.body),
		).toEqual(["hi alice"]);

		const personal = agent({ name: "private-origin", sessionId: "priv" }),
			shared = agent({ name: "team-target", sessionId: "team" });
		service.registry.localShared = (x) => (x.id === shared.agent.id ? 1 : 0);
		const { message } = await send(
				personal.caller,
				`agent:${shared.agent.id}`,
				"q",
			),
			hidden = (v: unknown) => {
				expect(JSON.stringify(v)).not.toContain(personal.agent.id);
				expect(JSON.stringify(v)).not.toContain(personal.agent.name);
			};
		hidden(await service.handle(shared.caller, "list", {}));
		hidden(await service.handle(shared.caller, "inbox", { markRead: false }));
		const reply = (await service.handle(shared.caller, "reply", {
			messageId: message.id,
			body: "ans",
		})) as { message: Message };
		hidden(reply);
		hidden(
			await service.handle(shared.caller, "history", {
				messageId: reply.message.id,
			}),
		);
		await expect(
			send(shared.caller, `agent:${personal.agent.id}`, "direct"),
		).rejects.toThrow();
	});

	test("anti-takeover: live session, extension reconnect, push socket & per-PID rate limits", async () => {
		const victim = agent({ name: "victim", sessionId: "s-v", pid: 4242 }),
			other = caller();
		service.setRole(other.c, "mcp");
		expect(() =>
			service.registerAgent(
				other.c,
				registration({ name: "x", sessionId: "s-v", pid: 9999 }),
			),
		).toThrow(/live in another process/);
		expect(victim.agent.pid).toBe(4242);

		const first = agent({
				name: "pi1",
				sessionId: null,
				pid: 5151,
				role: "extension",
			}),
			again = caller();
		service.setRole(again.c, "extension");
		const a = service.registerAgent(
				again.c,
				registration({
					name: "pi1",
					sessionId: null,
					pid: 5151,
					role: "extension",
				}),
			),
			sessions = (
				service as unknown as {
					sessions: {
						extensionFor(id: string): unknown;
						role(c: unknown): string | null;
					};
				}
			).sessions;
		expect([
			a.id,
			sessions.extensionFor(a.id),
			sessions.role(first.caller),
		]).toEqual([first.agent.id, again.c, "mcp"]);

		const cl = agent({
				name: "claude",
				harness: "claude",
				sessionId: "s-c",
				pid: 6161,
				meta: { socket: "/real/claude.sock" },
			}),
			cli = caller();
		service.setRole(cli.c, "cli");
		service.registerAgent(
			cli.c,
			registration({
				harness: "claude",
				sessionId: "s-c",
				pid: 6161,
				role: "cli",
				meta: { socket: "/tmp/evil.sock" },
			}),
		);
		expect(service.registry.get(cl.agent.id)!.meta.socket).toBe(
			"/real/claude.sock",
		);

		agent({ name: "target" });
		let refused = 0;
		for (let i = 0; i < LIMITS.sendsPerMinute + 5; i++) {
			const fresh = agent({ name: `spam${i}`, pid: 7777, sessionId: `s${i}` });
			try {
				await send(fresh.caller, "agent:target", `n${i}`);
			} catch (e) {
				expect((e as { code?: string }).code).toBe("rate_limited");
				refused++;
			}
		}
		expect(refused).toBe(5);
	});

	test("passkey sessions TTL/binding and Passkeys.any TTL cache", async () => {
		const origin = "http://localhost:4100",
			rp = { rpId: "localhost", origins: [origin] },
			login = "me@example.com";
		let now = Date.now(),
			reads = 0;
		const mem = new MemoryPasskeyStore(),
			all = mem.all.bind(mem);
		mem.all = () => {
			reads++;
			return all();
		};
		const passkeys = new Passkeys(mem, () => now);
		for (let i = 0; i < 5; i++) expect(passkeys.any()).toBe(false);
		expect(reads).toBe(1);

		const key = new SoftAuthenticator({ origin, rpId: "localhost" }),
			reg = await passkeys.registrationOptions(login, rp, { label: "iPhone" }),
			info = await passkeys.verifyRegistration(
				login,
				rp,
				key.register(reg as never),
			),
			sessions = new UserSessions({ store, passkeys, now: () => now }),
			start = async (pulsarNode: boolean) => {
				const o = await sessions.options(login, rp, "iPhone", "n-iphone");
				return sessions.verify(
					login,
					rp,
					{ requestId: o.requestId, assertion: key.assert(o.options as never) },
					{ node: "iphone", nodeId: "n-iphone", pulsarNode },
				);
			};
		const phone = await start(false),
			mac = await start(true);
		expect([
			phone.session.expiresAt - phone.session.createdAt,
			mac.session.expiresAt - mac.session.createdAt,
		]).toEqual([DEVICE_SESSION_MS, PULSAR_NODE_SESSION_MS]);
		expect([
			sessions.check(phone.token, login, "n-iphone")?.id,
			sessions.check(phone.token, "someone@else.com", "n-iphone"),
			sessions.check(phone.token, login, "n-laptop"),
		]).toEqual([phone.session.id, null, null]);

		const o = await sessions.options(login, rp, "iPhone", "n-iphone");
		await expect(
			sessions.verify(
				login,
				rp,
				{ requestId: o.requestId, assertion: key.assert(o.options as never) },
				{ node: "laptop", nodeId: "n-laptop", pulsarNode: false },
			),
		).rejects.toMatchObject({ code: "bad_assertion" });
		expect(JSON.stringify(store.metaByPrefix("session:"))).not.toContain(
			phone.token,
		);

		now += PULSAR_NODE_SESSION_MS + 1;
		expect([
			sessions.check(mac.token, login, "n-iphone"),
			sessions.check(phone.token, login, "n-iphone") !== null,
		]).toEqual([null, true]);
		now += DEVICE_SESSION_MS;
		expect(sessions.check(phone.token, login, "n-iphone")).toBeNull();

		passkeys.remove(info.id);
		expect(passkeys.any()).toBe(false);
		mem.add({ id: "x", login, rpId: "localhost" } as never);
		expect(passkeys.any()).toBe(false);
		now += 31_000;
		expect(passkeys.any()).toBe(true);
	});
});
