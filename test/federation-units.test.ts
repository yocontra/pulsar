import { describe, expect, test } from "bun:test";
import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { readPoolConfig } from "../src/federation/config.ts";
import { Federation } from "../src/federation/index.ts";
import { LocalFeed } from "../src/federation/local.ts";
import { PoolMembers } from "../src/federation/members.ts";
import {
	MAX_BATCH_BYTES,
	negotiate,
	parseHello,
	protocolRange,
} from "../src/federation/protocol.ts";
import { sendReceiptBatches } from "../src/federation/receipt-batches.ts";
import { readSse, sseStream } from "../src/federation/sse.ts";
import { cleanFedAgent, PoolState } from "../src/federation/state.ts";
import {
	isTailnetName,
	magicDnsSuffix,
	parseStatus,
	TailscaleTailnet,
	tailnetRpId,
} from "../src/federation/tailnet.ts";
import { RemoteTranscriptReader } from "../src/federation/transcripts.ts";
import { parseWhois } from "../src/http/identity.ts";
import { authorize, PulsarService } from "../src/service/index.ts";
import { probePeerPulsar, probePeers } from "../src/setup/mesh.ts";
import { Store } from "../src/store.ts";
import { withTempDir } from "./helpers.ts";
import { FakePresence, fakeCaller } from "./presence-fake.ts";

const OWNER = "me@example.com";
const STATUS = {
	BackendState: "Running",
	Self: {
		ID: "n1",
		StableID: "nSelf",
		DNSName: "studio.tail1234.ts.net.",
		UserID: 7,
		Online: true,
	},
	Peer: {
		key1: {
			StableID: "nMbp",
			DNSName: "mbp.tail1234.ts.net.",
			UserID: 7,
			Online: true,
		},
		key2: {
			StableID: "nCi",
			DNSName: "ci.tail1234.ts.net.",
			UserID: 99,
			Tags: ["tag:ci"],
			Online: true,
		},
		key3: {
			StableID: "nEve",
			DNSName: "eve-laptop.tail1234.ts.net.",
			UserID: 8,
			Online: false,
		},
		bad: { DNSName: "" },
	},
	User: {
		"7": { LoginName: OWNER },
		"8": { LoginName: "eve@example.com" },
		"99": { LoginName: "tagged-devices" },
	},
};

function makePoolPeer(name = "b", dnsName = `${name}.x.ts.net`) {
	const state = new PoolState();
	const peer = state.upsert(
		{
			nodeId: "n",
			name,
			dnsName,
			userId: "u",
			login: "me",
			tags: [],
			online: true,
		},
		{
			fedProtocol: [1, 1],
			features: [],
			pulsarVersion: "x",
			machineId: "mb",
			name,
		},
		1,
	);
	return { state, peer };
}

function withSvc(
	fn: (s: PulsarService, st: Store) => Promise<void> | void,
	opts: Record<string, unknown> = {},
) {
	const st = new Store(":memory:");
	const s = new PulsarService({
		store: st,
		scan: false,
		machine: "m",
		...opts,
	});
	return Promise.resolve(fn(s, st)).finally(() => {
		s.stop();
		st.close();
	});
}

test("stopping discovery cancels pending probes and ignores late replies", () =>
	withSvc(async (service, store) => {
		const signals: Array<AbortSignal | null | undefined> = [];
		let reply!: (r: Response) => void;
		const pending = new Promise<Response>((r) => (reply = r));
		const fed = new Federation(service, {
			owner: OWNER,
			tailnet: {
				status: async () => null,
				fetch: (_n, _p, init) => {
					signals.push(init?.signal);
					return pending;
				},
			},
		});
		try {
			const node = parseStatus(STATUS)!.peers[0]!;
			const probe = fed.probe(node);
			fed.stop();
			reply(
				Response.json({ name: "two", machineId: "two", fedProtocol: [1, 1] }),
			);
			expect([await probe, signals[0]?.aborted, store.peers()]).toEqual([
				null,
				true,
				[],
			]);
			expect(await fed.probe(node)).toBeNull();
			expect(signals).toHaveLength(1);
		} finally {
			fed.stop();
		}
	}));

describe("tailnet status & MagicDNS", () => {
	test("parses self, peers, IPs, tagged self, whois join & restricts fetch to MagicDNS /fed/v1", async () => {
		const st = parseStatus(STATUS)!;
		expect([st.self.name, st.self.ownerLogin, st.self.ips]).toEqual([
			"studio",
			OWNER,
			undefined,
		]);
		expect(st.peers.map((p) => p.name)).toEqual(["mbp", "ci", "eve-laptop"]);
		expect(st.peers[1]!.tags).toEqual(["tag:ci"]);
		expect([st.peers[2]!.login, st.peers[2]!.online]).toEqual([
			"eve@example.com",
			false,
		]);
		expect(parseStatus({ ...STATUS, BackendState: "Stopped" })).toBeNull();
		expect(
			parseStatus({
				...STATUS,
				Self: {
					...STATUS.Self,
					TailscaleIPs: ["100.64.0.1", "fd7a:115c:a1e0::1", "192.168.1.2"],
				},
			})!.self.ips,
		).toEqual(["100.64.0.1", "fd7a:115c:a1e0::1"]);
		expect(
			parseStatus({
				...STATUS,
				Self: { ...STATUS.Self, UserID: 99, Tags: ["tag:server"] },
			})!.self.ownerLogin,
		).toBeNull();

		const whois = parseWhois({
			Node: {
				ID: 6923766725958414,
				StableID: "nMbp",
				Name: "mbp.tail1234.ts.net.",
				ComputedName: "mbp",
			},
			UserProfile: { LoginName: OWNER },
		})!;
		expect(st.peers[0]!).toMatchObject({
			nodeId: whois.nodeId,
			login: whois.login,
		});

		const ts = "tail1234.ts.net";
		const hs = "mesh.corp.example";
		for (const [h, d, ok] of [
			["studio.tail1234.ts.net", ts, true],
			["evil.com", ts, false],
			["studio.ts.net.evil.com", ts, false],
			["a.b.tail1234.ts.net", ts, false],
			["studio.tail1234.ts.net", null, false],
			["PULSAR-HS-A.Mesh.Corp.Example.", hs, true],
			["bad_name.mesh.corp.example", hs, false],
		] as const)
			expect(isTailnetName(h, d)).toBe(ok);
		expect(magicDnsSuffix("studio.mesh.corp.example.")).toBe(hs);
		expect(magicDnsSuffix("studio")).toBeNull();

		const t = new TailscaleTailnet(7337, async () => ({
			ok: false,
			stdout: "",
			stderr: "",
		}));
		const node = {
			nodeId: "x",
			name: "x",
			dnsName: "x.example.com",
			userId: null,
			login: null,
			tags: [],
			online: true,
		};
		await expect(t.fetch(node, "/fed/v1/hello")).rejects.toThrow(
			"not a tailnet name",
		);
		await expect(
			t.fetch({ ...node, dnsName: "x.tail1.ts.net" }, "/api/v1/agents"),
		).rejects.toThrow("/fed/v1");
		expect(await t.status()).toBeNull();
	});
});

describe("pool membership", () => {
	const st = parseStatus(STATUS)!;
	const [mbp, ci, eve] = st.peers as [
		(typeof st.peers)[0],
		(typeof st.peers)[0],
		(typeof st.peers)[0],
	];
	const row = (
		n: { nodeId: string; name: string; login: string | null },
		verdict: "allow" | "deny",
	) => ({ nodeId: n.nodeId, name: n.name, login: n.login, verdict, at: 0 });

	test("admits owner/allowed/denied, enforces nodeId (F4) & pool.json is display-only", () =>
		withTempDir("pulsar-pool-", async (dir) => {
			const path = join(dir, "pool.json");
			const m = new PoolMembers(null, path);
			expect([
				m.admits(mbp, OWNER),
				m.admits(ci, OWNER),
				m.admits(eve, OWNER),
			]).toEqual([true, false, false]);
			m.set(row(ci, "allow"));
			m.set(row(mbp, "deny"));
			expect([m.admits(ci, OWNER), m.admits(mbp, OWNER)]).toEqual([
				true,
				false,
			]);
			await m.flushMirror();
			expect(readPoolConfig(path).allow).toEqual(["ci"]);
			writeFileSync(path, JSON.stringify({ allow: ["eve-laptop"] }));
			expect(m.admits(eve, OWNER)).toBe(false);
			expect(readFileSync(path, "utf8")).toContain("eve-laptop");

			m.set({
				nodeId: "n-old",
				name: "old",
				login: OWNER,
				verdict: "deny",
				at: 0,
			});
			m.set({
				nodeId: "n-ci",
				name: "ci-runner",
				login: "tagged-devices",
				verdict: "allow",
				at: 0,
			});
			for (const [caller, ok] of [
				[{ login: OWNER, node: "renamed", nodeId: "n-old" }, false],
				[
					{ login: "eve@example.com", node: "ci-runner", nodeId: "n-ci" },
					false,
				],
				[{ login: "tagged-devices", node: "renamed", nodeId: "n-ci" }, true],
			] as const)
				expect(m.admitsCaller(caller, OWNER)).toBe(ok);
		}));

	test("`pulsar mesh` allow/forget/owner check OS presence, audit & drop bindings (F5)", () => {
		const native = new FakePresence("denied", "granted", "granted", "granted");
		return withSvc(
			async (service, store) => {
				service.poolStatus = async () => st;
				const notices: string[] = [];
				const forgotten: string[] = [];
				service.events.on("security", (n) => notices.push(n.kind));
				service.onPoolForget = (id) => forgotten.push(id);
				const agent = service.registry.upsert({
					harness: "claude",
					sessionId: "s-pool",
					pid: null,
					cwd: "/repo",
					project: "repo",
					branch: "main",
					tags: [],
					meta: {},
					registered: true,
				});
				const agentP = { kind: "agent" as const, agentId: agent.id };
				expect(() => authorize(agentP, "pool.change")).not.toThrow();
				const a = fakeCaller(agentP);
				await expect(
					service.poolAdmin.change(a.caller, "allow", "CI"),
				).rejects.toMatchObject({ code: "denied" });
				expect(service.poolMembers.admits(ci, OWNER)).toBe(false);
				expect(native.shown[0]).toContain("allow ci");
				expect(
					await service.poolAdmin.change(a.caller, "allow", "CI"),
				).toMatchObject({ ok: true, method: "Touch ID" });
				expect(service.poolMembers.admits(ci, OWNER)).toBe(true);
				expect(notices).toContain("pool-changed");
				const ops = (
					store.db.prepare("SELECT op, ok FROM audit ORDER BY id").all() as {
						op: string;
						ok: number;
					}[]
				).map((x) => `${x.op}:${x.ok}`);
				expect(ops).toEqual(
					expect.arrayContaining([
						"presence.denied:0",
						"presence.granted:1",
						"pool.change:1",
					]),
				);
				await expect(
					service.poolAdmin.change(
						fakeCaller({ kind: "peer", machineId: "x", node: "y" }).caller,
						"allow",
						"CI",
					),
				).rejects.toMatchObject({ code: "forbidden" });

				const op = fakeCaller({ kind: "terminal" as const }).caller;
				const peer = (id: string, name: string, node: string) => ({
					machineId: id,
					name,
					node,
					dnsName: `${name}.tailnet.ts.net`,
					allowed: true,
					pulsarVersion: "2.0.0",
					fedProtocol: [1, 1] as [number, number],
					lastSeen: 0,
				});
				store.savePeer(peer("mid-ci", ci.name, ci.nodeId), Date.now());
				store.savePeer(peer("mid-other", "other", "n-other"), Date.now());
				expect(
					(
						await service.poolAdmin.change(
							op,
							"forget",
							`${ci.name}.tailnet.ts.net.`,
						)
					).change,
				).toContain("and its machine id");
				expect(store.peers().map((p) => p.machineId)).toEqual(["mid-other"]);
				expect(forgotten).toEqual(["mid-ci"]);
				await expect(
					service.poolAdmin.change(op, "owner", "not-a-login"),
				).rejects.toMatchObject({ code: "bad_request" });
				await service.poolAdmin.change(op, "owner", OWNER);
				expect(service.poolMembers.owner).toBe(OWNER);
			},
			{ presence: { native } },
		);
	});
});

describe("protocol & SSE", () => {
	test("negotiation, SSE round-trip, frame limit, cancellation & error teardown", async () => {
		expect([
			negotiate([1, 1], [1, 3]),
			negotiate([1, 2], [1, 3]),
			negotiate([1, 1], [2, 3]),
			protocolRange([2, 1]),
			protocolRange("1"),
		]).toEqual([1, 2, null, null, null]);
		expect(protocolRange([1, 2])).toEqual([1, 2]);

		const body = sseStream((s) => {
			s("delta", { seq: 1, text: "a\nb" });
			s("snapshot", { seq: 2 });
			return () => {};
		});
		const got: [string, unknown][] = [];
		const ac = new AbortController();
		await readSse(
			body,
			(e, d) => {
				got.push([e, JSON.parse(d)]);
				if (got.length === 2) ac.abort();
			},
			ac.signal,
		);
		expect(got).toEqual([
			["delta", { seq: 1, text: "a\nb" }],
			["snapshot", { seq: 2 }],
		]);

		const frame = "data: 1234";
		const read = (chunks: string[]) => {
			const evs: string[] = [];
			const stream = new ReadableStream<Uint8Array>({
				start(c) {
					for (const chunk of chunks)
						c.enqueue(new TextEncoder().encode(chunk));
					c.close();
				},
			});
			return readSse(
				stream,
				(_, d) => evs.push(d),
				undefined,
				frame.length,
			).then(() => evs);
		};
		expect(await read([`${frame}\n`, `\n${frame}\n\n`])).toEqual([
			"1234",
			"1234",
		]);
		await expect(read([frame, "5\n\n"])).rejects.toThrow("event too large");

		for (const abortBefore of [false, true]) {
			const c = new AbortController();
			let cancelled = false;
			const stream = new ReadableStream<Uint8Array>({
				start(ctrl) {
					ctrl.enqueue(new TextEncoder().encode("data: one\n\ndata: two\n\n"));
				},
				cancel() {
					cancelled = true;
				},
			});
			const evs: string[] = [];
			if (abortBefore) c.abort();
			await readSse(
				stream,
				(_, d) => {
					evs.push(d);
					c.abort();
				},
				c.signal,
			);
			expect([evs, cancelled, stream.locked]).toEqual([
				abortBefore ? [] : ["one"],
				true,
				false,
			]);
		}

		let stopped = false;
		const errBody = sseStream((s) => {
			s("delta", {});
			return () => {
				stopped = true;
			};
		});
		await expect(
			readSse(errBody, () => {
				throw new Error("subscriber stopped");
			}),
		).rejects.toThrow("subscriber stopped");
		expect([stopped, errBody.locked]).toEqual([true, false]);

		let closed = 0;
		await sseStream((_s, end) => {
			end();
			return () => {
				closed++;
			};
		}).cancel();
		expect(closed).toBe(1);
	});
});

describe("registry gossip & security regressions (units)", () => {
	test("LocalFeed deltas, PoolState ordering, peer rename, repoUrl, F7 & F6", () =>
		withSvc(async (service) => {
			const feed = new LocalFeed(service, 2);
			const add = (i: number) =>
				service.registry.upsert({
					harness: "x",
					sessionId: `s${i}`,
					pid: null,
					cwd: null,
					project: "p",
					branch: null,
					tags: [],
					meta: {},
					registered: false,
					status: "idle",
				});
			add(0);
			expect(feed.tick()?.seq).toBe(1);
			expect(feed.tick()).toBeNull();
			add(1);
			feed.tick();
			add(2);
			feed.tick();
			expect(feed.digest("m")).toMatchObject({ seq: 3, agentCount: 3 });
			expect(feed.since(feed.bootId, 1)?.map((d) => d.seq)).toEqual([2, 3]);
			expect(feed.since(feed.bootId, 0)).toBeNull();
			expect(feed.since("other-boot", 3)).toBeNull();

			const { state, peer } = makePoolPeer();
			const rec = (id: string, extra: Record<string, unknown> = {}) => ({
				id,
				name: id,
				harness: "pi",
				tags: ["needs:you", "role:x"],
				status: "idle",
				...extra,
			});
			state.snapshot(peer, "boot1", 5, [rec("x1"), rec("bad/id"), { nope: 1 }]);
			expect(state.get("mb/x1")!.tags).toEqual(["role:x", "machine:b"]);
			expect(state.delta(peer, "boot1", 6, [rec("x2")], [])).toBe(true);
			expect(state.delta(peer, "boot1", 6, [rec("x3")], [])).toBe("stale");
			expect(state.delta(peer, "boot1", 8, [rec("x3")], [])).toBe(false);
			expect(state.delta(peer, "boot1", 7, [], ["x1"])).toBe(true);
			expect(state.agents().map((a) => a.id)).toEqual(["mb/x2"]);
			state.upsert(peer.node, { ...peer.hello!, name: "desk" }, 1);
			expect(state.agents()[0]).toMatchObject({
				machine: "desk",
				tags: ["role:x", "machine:desk"],
			});

			expect(
				cleanFedAgent({
					id: "a",
					name: "a",
					harness: "h",
					repoUrl: "https://github.com/o/r",
				})?.repoUrl,
			).toBe("https://github.com/o/r");
			for (const bad of [
				"javascript:alert(1)",
				"https://user:token@github.com/o/r",
				"ssh://git@github.com/o/r",
				"https://github.com/o/r?t=1",
				null,
			])
				expect(
					cleanFedAgent({ id: "a", name: "a", harness: "h", repoUrl: bad })
						?.repoUrl,
				).toBeUndefined();

			const local = service.registry.upsert({
				harness: "peer-machine/user",
				sessionId: "me@example.com/x",
				pid: null,
				cwd: null,
				project: null,
				branch: null,
				tags: [],
				meta: {},
				registered: false,
			});
			expect(local.id).not.toContain("/");
			expect(service.registry.from(local.id)).toBe(local);

			state.snapshot(peer, "boot", 1, [
				{
					id: "x1",
					name: "operator",
					harness: "pi",
					status: "idle",
					machine: "studio",
					activity: "hi\u001b]52;c;ZXZpbA==\u0007 there‮",
					tags: ["machine:studio", "role:x"],
				},
			]);
			expect(state.get("mb/x1")!).toMatchObject({
				name: "operator-agent",
				machine: "desk",
				tags: ["role:x", "machine:desk"],
				activity: "hi]52;c;ZXZpbA== there",
			});
			expect(
				parseHello(
					{
						fedProtocol: [1, 1],
						machineId: "m",
						name: "x\u001b[2J",
						pulsarVersion: "\u001b[2J9.9.9",
					},
					"fallback",
				),
			).toMatchObject({ name: "x[2J", pulsarVersion: "[2J9.9.9" });

			const seen: { url: string; redirect?: string }[] = [];
			const fakeFetch = (async (url: string, init?: RequestInit) => {
				seen.push({ url, redirect: init?.redirect });
				return Response.json({
					fedProtocol: [1, 1],
					machineId: "m",
					name: "ci",
					pulsarVersion: "2.0.0",
				});
			}) as unknown as typeof fetch;
			expect(
				await probePeerPulsar(
					"evil.example.com",
					7337,
					fakeFetch,
					1500,
					"tail-fake.ts.net",
				),
			).toBeNull();
			expect(seen).toHaveLength(0);
			await probePeerPulsar(
				"ci.tail-fake.ts.net",
				7337,
				fakeFetch,
				1500,
				"tail-fake.ts.net",
			);
			expect(seen[0]!.redirect).toBe("error");
			seen.length = 0;
			const p = (name: string, sameUser: boolean, tagged: boolean) => ({
				name,
				dnsName: `${name}.tail-fake.ts.net`,
				os: "linux",
				online: true,
				sameUser,
				tagged,
			});
			const reports = await probePeers(
				[p("mine", true, false), p("ci", false, true), p("other", false, true)],
				7337,
				fakeFetch,
				["ci"],
				"tail-fake.ts.net",
			);
			expect(reports.map((r) => [r.peer.name, r.pulsar !== null])).toEqual([
				["mine", true],
				["ci", true],
				["other", false],
			]);
			expect(seen.some((s) => s.url.includes("other"))).toBe(false);
		}));

	test("child observations, approvals, remote turns & malformed turns", async () => {
		const { state, peer } = makePoolPeer("b", "b.test");
		const child = (key: string, status = "busy") => ({
			key,
			status,
			name: key,
		});
		const rec = (children: unknown[]) => ({
			id: "claude:p",
			name: "parent",
			harness: "claude",
			childStatuses: children,
		});
		expect(
			cleanFedAgent(
				rec([
					child("a"),
					child("a", "idle"),
					child("invalid/path"),
					child("a".repeat(310)),
					child("invalid", "bad"),
					...Array.from({ length: 300 }, (_, i) => child(String(i))),
				]),
			)?.childStatuses,
		).toHaveLength(196);
		const changes: string[] = [];
		const gone: string[] = [];
		state.onParentGone = (a) => gone.push(a.id);
		state.onChildStatus = (a) => changes.push(a.status);
		state.setLink(peer, "tailnet");
		state.snapshot(peer, "b1", 5, [rec([child("a")])]);
		state.setLink(peer, "asleep");
		expect(state.observedSubagents()).toEqual([]);
		state.setLink(peer, "tailnet");
		state.snapshot(peer, "b1", 6, [
			{ id: "claude:p", name: "parent", harness: "claude" },
		]);
		state.delta(peer, "b1", 7, [rec([child("a", "idle")])], []);
		expect(changes).toEqual(["idle"]);
		expect(state.observedSubagents()[0]).toMatchObject({
			id: "mb/claude:p/sub:a",
			status: "idle",
		});
		state.snapshot(peer, "b1", 8, []);
		expect(gone).toEqual(["mb/claude:p"]);

		const announced: string[] = [];
		const idle: string[] = [];
		const turns: Array<
			{ address: string } & Parameters<PoolState["onTurn"]>[1]
		> = [];
		state.onApproval = (a) => announced.push(`${a.requestId}:${a.state}`);
		state.onIdle = (a) => idle.push(a);
		state.onTurn = (address, t) => turns.push({ address, ...t });
		const prompt = (s: string) => ({
			requestId: "q1",
			tool: "Bash",
			input: { command: "ls" },
			inputHash: "h",
			state: s,
			createdAt: 1,
			expiresAt: 2,
		});
		const flush = () => new Promise((r) => queueMicrotask(() => r(null)));
		const at = Date.now();
		state.snapshot(peer, "boot", 1, [
			{
				id: "x1",
				name: "x1",
				harness: "pi",
				tags: [],
				status: "busy",
				approvals: [prompt("pending")],
				turn: { kind: "finished", at },
			},
		]);
		await flush();
		state.snapshot(peer, "boot", 9, [
			{
				id: "x1",
				name: "x1",
				harness: "pi",
				tags: [],
				status: "idle",
				approvals: [prompt("pending")],
			},
		]);
		await flush();
		expect([announced, idle, turns]).toEqual([
			["mb/q1:pending"],
			["mb/x1"],
			[],
		]);
		const summary = {
			text: "Done",
			turnId: "p",
			event: "answer",
			resultAt: at - 10,
		};
		state.delta(
			peer,
			"boot",
			10,
			[
				{
					id: "x1",
					name: "x1",
					harness: "pi",
					status: "idle",
					turn: { kind: "finished", at, conversation: "pi:before", summary },
					catchUpConversation: "pi:after",
				},
			],
			[],
		);
		await flush();
		expect(state.agents()[0]?.meta.catchUpConversation).toBe("pi:after");
		state.delta(
			peer,
			"boot",
			11,
			[
				{
					id: "x1",
					name: "x1",
					harness: "pi",
					status: "idle",
					turn: { kind: "failed", at: at - 11 * 60_000 },
				},
			],
			[],
		);
		await flush();
		expect(turns).toEqual([
			{
				address: "mb/x1",
				kind: "finished",
				at,
				conversation: "mb/pi:before",
				summary,
			},
		]);
		for (const bad of [
			{ kind: "exploded", at: 5 },
			{ kind: "failed", at: 0 },
		])
			expect(
				cleanFedAgent({ id: "a", name: "a", harness: "h", turn: bad })?.turn,
			).toBeUndefined();
	});
});

describe("tailnet RP id, remote transcripts & receipt batches", () => {
	test.each([
		["node.tail1234.ts.net", undefined, "tail1234.ts.net"],
		["Node.Tail1234.TS.NET.", undefined, "tail1234.ts.net"],
		["node.foo.c.ts.net", undefined, "node.foo.c.ts.net"],
		["studio.mesh.corp.example", undefined, "mesh.corp.example"],
		["studio.vpn.example.co.uk", undefined, "vpn.example.co.uk"],
		["studio.github.io", undefined, "studio.github.io"],
		["studio", undefined, "studio"],
		["studio.mesh.corp.example", "corp.example", "corp.example"],
	] as const)("tailnetRpId(%s, %s) -> %s", (name, override, expected) => {
		expect(tailnetRpId(name, override)).toBe(expected);
	});

	test("override validation, remote media URL rewrite, gap reconnect & receipt batching", async () => {
		for (const over of ["example", "other.example.com", "ample.corp.example"])
			expect(() => tailnetRpId("studio.mesh.corp.example", over)).toThrow();
		expect(() => tailnetRpId("node.tail1234.ts.net", "ts.net")).toThrow(
			"public suffix",
		);

		const home = (id: string) =>
			`/api/v1/agents/a1/transcript/images/${encodeURIComponent(id)}`;
		const reader = new RemoteTranscriptReader({
			act: async () => ({
				page: {
					events: [
						{
							id: "e1",
							ts: 1,
							role: "user",
							kind: "text",
							text: "doc",
							images: [
								{ id: "e1#img0", mediaType: "image/png", url: home("e1#img0") },
							],
							documents: [
								{
									id: "e1#doc0",
									mediaType: "application/pdf",
									url: home("e1#doc0"),
									name: "spec.pdf",
								},
							],
						},
					],
					cursor: null,
				},
			}),
		} as never);
		const page = await reader.page("m1/a1", null);
		const here = (id: string) =>
			`/api/v1/agents/m1%2Fa1/transcript/images/${encodeURIComponent(id)}`;
		expect(page.events[0]!.images![0]!.url).toBe(here("e1#img0"));
		expect(page.events[0]!.documents![0]!.url).toBe(here("e1#doc0"));
		reader.close();

		const enc = new TextEncoder();
		let calls = 0;
		const r2 = new RemoteTranscriptReader({
			state: {
				peers: new Map([["m1", { link: "tailnet", node: {}, version: 1 }]]),
			},
			ownerLogin: "me",
			nodeName: "here",
			request: async () => {
				const n = ++calls;
				return new Response(
					new ReadableStream<Uint8Array>({
						start(c) {
							c.enqueue(
								enc.encode(
									`event: transcript\ndata: ${JSON.stringify({ events: [{ id: `e${n}`, ts: 1, role: "user", kind: "text", text: `e${n}` }] })}\n\n`,
								),
							);
							if (n === 1) c.close();
						},
					}),
					{ status: 200 },
				);
			},
		} as never);
		const seen: string[] = [];
		const off = r2.subscribe("m1/a1", (evs) =>
			seen.push(...evs.map((e) => (e.id.startsWith("gap:") ? "gap" : e.text))),
		);
		const end = Date.now() + 5000;
		while (seen.length < 3 && Date.now() < end)
			await new Promise((r) => setTimeout(r, 50));
		off();
		r2.close();
		expect(seen).toEqual(["e1", "gap", "e2"]);

		const updates = Array.from({ length: 501 }, (_, i) => ({
			frame: { type: "receipts" as const, messageId: String(i), receipts: [] },
			sig: "new",
		}));
		const marked = new Set<string>();
		const sizes: number[] = [];
		await expect(
			sendReceiptBatches(
				updates,
				async (frames) => {
					sizes.push(frames.length);
					if (sizes.length === 2) throw new Error("disconnected");
					return frames.map(() => ({ ok: true }));
				},
				(id) => marked.add(id),
			),
		).rejects.toThrow("disconnected");
		expect([sizes, marked.size, marked.has("500")]).toEqual([
			[500, 1],
			500,
			false,
		]);

		const receipt = {
			agentId: "a",
			agentName: "a",
			state: "done" as const,
			via: null,
			detail: "😀".repeat(500),
			updatedAt: 1,
		};
		let count = 0;
		let acked = false;
		await sendReceiptBatches(
			[
				{
					frame: {
						type: "receipts" as const,
						messageId: "broadcast",
						receipts: Array(4200).fill(receipt),
					},
					sig: "new",
				},
			],
			async (frames) => {
				expect(
					Buffer.byteLength(JSON.stringify({ frames })),
				).toBeLessThanOrEqual(MAX_BATCH_BYTES);
				expect(acked).toBe(false);
				count += frames.reduce((t, f) => t + f.receipts.length, 0);
				return frames.map(() => ({ ok: true }));
			},
			() => {
				acked = true;
			},
		);
		expect([count, acked]).toEqual([4200, true]);
	}, 10_000);
});
