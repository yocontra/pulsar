import { describe, expect, test } from "bun:test";
import { writeFileSync } from "node:fs";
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
import { PulsarService } from "../src/service/index.ts";
import { probePeerPulsar } from "../src/setup/mesh.ts";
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

describe("federation units", () => {
	test("discovery stop, tailnet status, MagicDNS & fetch boundaries", () =>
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

			const st = parseStatus(STATUS)!;
			expect([
				st.self.name,
				st.self.ownerLogin,
				st.peers.map((p) => p.name),
			]).toEqual(["studio", OWNER, ["mbp", "ci", "eve-laptop"]]);
			expect(parseStatus({ ...STATUS, BackendState: "Stopped" })).toBeNull();
			const whois = parseWhois({
				Node: { ID: 1, StableID: "nMbp", Name: "mbp.tail1234.ts.net." },
				UserProfile: { LoginName: OWNER },
			})!;
			expect(st.peers[0]!).toMatchObject({
				nodeId: whois.nodeId,
				login: whois.login,
			});

			expect(isTailnetName("studio.tail1234.ts.net", "tail1234.ts.net")).toBe(
				true,
			);
			expect(isTailnetName("studio.ts.net.evil.com", "tail1234.ts.net")).toBe(
				false,
			);
			expect([
				magicDnsSuffix("studio.mesh.corp.example."),
				magicDnsSuffix("studio"),
			]).toEqual(["mesh.corp.example", null]);

			const t = new TailscaleTailnet(7337, async () => ({
				ok: false,
				stdout: "",
				stderr: "",
			}));
			const n = {
				nodeId: "x",
				name: "x",
				dnsName: "x.example.com",
				userId: null,
				login: null,
				tags: [],
				online: true,
			};
			await expect(t.fetch(n, "/fed/v1/hello")).rejects.toThrow(
				"not a tailnet name",
			);
			await expect(
				t.fetch({ ...n, dnsName: "x.tail1.ts.net" }, "/api/v1/agents"),
			).rejects.toThrow("/fed/v1");
		}));

	test("pool membership (F4), poolAdmin OS presence & forget (F5)", async () => {
		const st = parseStatus(STATUS)!;
		const [mbp, ci, eve] = st.peers as [
			(typeof st.peers)[0],
			(typeof st.peers)[0],
			(typeof st.peers)[0],
		];
		await withTempDir("pulsar-pool-", async (dir) => {
			const path = join(dir, "pool.json");
			const m = new PoolMembers(null, path);
			expect([
				m.admits(mbp, OWNER),
				m.admits(ci, OWNER),
				m.admits(eve, OWNER),
			]).toEqual([true, false, false]);
			m.set({
				nodeId: ci.nodeId,
				name: ci.name,
				login: ci.login,
				verdict: "allow",
				at: 0,
			});
			m.set({
				nodeId: mbp.nodeId,
				name: mbp.name,
				login: mbp.login,
				verdict: "deny",
				at: 0,
			});
			expect([m.admits(ci, OWNER), m.admits(mbp, OWNER)]).toEqual([
				true,
				false,
			]);
			await m.flushMirror();
			expect(readPoolConfig(path).allow).toEqual(["ci"]);
			writeFileSync(path, JSON.stringify({ allow: ["eve-laptop"] }));
			expect(m.admits(eve, OWNER)).toBe(false);

			m.set({
				nodeId: "n-ci",
				name: "ci-runner",
				login: "tagged-devices",
				verdict: "allow",
				at: 0,
			});
			expect(
				m.admitsCaller(
					{ login: "eve@example.com", node: "ci-runner", nodeId: "n-ci" },
					OWNER,
				),
			).toBe(false);
			expect(
				m.admitsCaller(
					{ login: "tagged-devices", node: "renamed", nodeId: "n-ci" },
					OWNER,
				),
			).toBe(true);
		});

		const native = new FakePresence("denied", "granted", "granted");
		await withSvc(
			async (service, store) => {
				service.poolStatus = async () => st;
				const notices: string[] = [],
					forgotten: string[] = [];
				service.events.on("security", (n) => notices.push(n.kind));
				service.onPoolForget = (id) => forgotten.push(id);
				const ag = service.registry.upsert({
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
				const a = fakeCaller({ kind: "agent", agentId: ag.id });
				await expect(
					service.poolAdmin.change(a.caller, "allow", "CI"),
				).rejects.toMatchObject({ code: "denied" });
				expect(
					await service.poolAdmin.change(a.caller, "allow", "CI"),
				).toMatchObject({ ok: true, method: "Touch ID" });
				expect([
					service.poolMembers.admits(ci, OWNER),
					notices.includes("pool-changed"),
				]).toEqual([true, true]);

				const op = fakeCaller({ kind: "terminal" as const }).caller;
				store.savePeer(
					{
						machineId: "mid-ci",
						name: ci.name,
						node: ci.nodeId,
						dnsName: `${ci.name}.tailnet.ts.net`,
						allowed: true,
						pulsarVersion: "2.0.0",
						fedProtocol: [1, 1],
						lastSeen: 0,
					},
					Date.now(),
				);
				expect(
					(
						await service.poolAdmin.change(
							op,
							"forget",
							`${ci.name}.tailnet.ts.net.`,
						)
					).change,
				).toContain("and its machine id");
				expect([store.peers(), forgotten]).toEqual([[], ["mid-ci"]]);
			},
			{ presence: { native } },
		);
	});

	test("protocol negotiation & SSE streaming/limits/abort teardown", async () => {
		expect([
			negotiate([1, 1], [1, 3]),
			negotiate([1, 1], [2, 3]),
			protocolRange([2, 1]),
			protocolRange([1, 2]),
		]).toEqual([1, null, null, [1, 2]]);

		const body = sseStream((s) => {
			s("delta", { seq: 1 });
			s("snapshot", { seq: 2 });
			return () => {};
		});
		const got: [string, unknown][] = [],
			ac = new AbortController();
		await readSse(
			body,
			(e, d) => {
				got.push([e, JSON.parse(d)]);
				if (got.length === 2) ac.abort();
			},
			ac.signal,
		);
		expect(got).toEqual([
			["delta", { seq: 1 }],
			["snapshot", { seq: 2 }],
		]);

		const oversized = new ReadableStream<Uint8Array>({
			start(c) {
				c.enqueue(new TextEncoder().encode("data: 12345\n\n"));
				c.close();
			},
		});
		await expect(readSse(oversized, () => {}, undefined, 10)).rejects.toThrow(
			"event too large",
		);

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
	});

	test("LocalFeed, PoolState, F6/F7 sanitization, probing, children, turns & malformed inputs", () =>
		withSvc(async (service) => {
			const feed = new LocalFeed(service, 2);
			for (let i = 0; i < 3; i++) {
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
				feed.tick();
			}
			expect(feed.digest("m")).toMatchObject({ seq: 3, agentCount: 3 });
			expect([
				feed.since(feed.bootId, 1)?.map((d) => d.seq),
				feed.since(feed.bootId, 0),
			]).toEqual([[2, 3], null]);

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
			expect([
				state.get("mb/x1")!.tags,
				state.delta(peer, "boot1", 6, [rec("x2")], []),
				state.delta(peer, "boot1", 6, [rec("x3")], []),
				state.delta(peer, "boot1", 8, [rec("x3")], []),
			]).toEqual([["role:x", "machine:b"], true, "stale", false]);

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
			])
				expect(
					cleanFedAgent({ id: "a", name: "a", harness: "h", repoUrl: bad })
						?.repoUrl,
				).toBeUndefined();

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
				machine: "b",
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

			const seen: { redirect?: string }[] = [];
			const fakeFetch = (async (_url: string, init?: RequestInit) => {
				seen.push({ redirect: init?.redirect });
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
			await probePeerPulsar(
				"ci.tail-fake.ts.net",
				7337,
				fakeFetch,
				1500,
				"tail-fake.ts.net",
			);
			expect(seen[0]!.redirect).toBe("error");

			const { state: cs, peer: cp } = makePoolPeer("b", "b.test");
			const ch = (key: string, status = "busy") => ({ key, status, name: key });
			expect(
				cleanFedAgent({
					id: "claude:p",
					name: "p",
					harness: "claude",
					childStatuses: [
						ch("a"),
						ch("invalid/path"),
						...Array.from({ length: 300 }, (_, i) => ch(String(i))),
					],
				})?.childStatuses,
			).toHaveLength(199);
			const changes: string[] = [],
				announced: string[] = [],
				turns: unknown[] = [];
			cs.onChildStatus = (a) => changes.push(a.status);
			cs.onApproval = (a) => announced.push(`${a.requestId}:${a.state}`);
			cs.onTurn = (address, t) => turns.push({ address, ...t });
			const at = Date.now(),
				summary = {
					text: "Done",
					turnId: "p",
					event: "answer",
					resultAt: at - 10,
				};
			cs.snapshot(cp, "boot", 1, [
				{
					id: "x1",
					name: "x1",
					harness: "pi",
					tags: [],
					status: "busy",
					approvals: [
						{
							requestId: "q1",
							tool: "Bash",
							input: { command: "ls" },
							inputHash: "h",
							state: "pending",
							createdAt: 1,
							expiresAt: 2,
						},
					],
					childStatuses: [ch("a")],
				},
			]);
			cs.delta(
				cp,
				"boot",
				2,
				[
					{
						id: "x1",
						name: "x1",
						harness: "pi",
						status: "idle",
						childStatuses: [ch("a", "idle")],
						turn: { kind: "finished", at, conversation: "pi:before", summary },
						catchUpConversation: "pi:after",
					},
				],
				[],
			);
			await new Promise((r) => queueMicrotask(() => r(null)));
			expect([
				changes,
				announced,
				cs.agents()[0]?.meta.catchUpConversation,
			]).toEqual([["idle"], ["mb/q1:pending"], "pi:after"]);
			expect(turns).toEqual([
				{
					address: "mb/x1",
					kind: "finished",
					at,
					conversation: "mb/pi:before",
					summary,
				},
			]);
			expect(
				cleanFedAgent({
					id: "a",
					name: "a",
					harness: "h",
					turn: { kind: "exploded", at: 5 },
				})?.turn,
			).toBeUndefined();
		}));

	test.each([
		["Node.Tail1234.TS.NET.", undefined, "tail1234.ts.net"],
		["studio.mesh.corp.example", undefined, "mesh.corp.example"],
		["studio.mesh.corp.example", "corp.example", "corp.example"],
	] as const)("tailnetRpId(%s, %s) -> %s", (name, override, expected) => {
		expect(tailnetRpId(name, override)).toBe(expected);
	});

	test("tailnetRpId guards, RemoteTranscriptReader rewrite/gap & receipt batching", async () => {
		expect(() =>
			tailnetRpId("studio.mesh.corp.example", "other.example.com"),
		).toThrow();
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
		expect([
			page.events[0]!.images![0]!.url,
			page.events[0]!.documents![0]!.url,
		]).toEqual([here("e1#img0"), here("e1#doc0")]);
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

		const receipt = {
			agentId: "a",
			agentName: "a",
			state: "done" as const,
			via: null,
			detail: "😀".repeat(500),
			updatedAt: 1,
		};
		let count = 0,
			acked = false;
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
