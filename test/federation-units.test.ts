import { describe, expect, test } from "bun:test";
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { RemoteFilesRelay } from "../src/federation/attachments.ts";
import { readPoolConfig } from "../src/federation/config.ts";
import { Federation } from "../src/federation/index.ts";
import { LocalFeed } from "../src/federation/local.ts";
import { type FedOutboxCtx, flush } from "../src/federation/outbox.ts";
import {
	type FrameResult,
	fedReceipt,
	MAX_BATCH_BYTES,
	negotiate,
	parseHello,
	protocolRange,
	type UpFrame,
} from "../src/federation/protocol.ts";
import { sendReceiptBatches } from "../src/federation/receipt-batches.ts";
import { readSse, sseStream } from "../src/federation/sse.ts";
import { cleanFedAgent, PoolState } from "../src/federation/state.ts";
import { RemoteTranscriptReader } from "../src/federation/transcripts.ts";
import {
	isTailnetName,
	magicDnsSuffix,
	parseStatus,
	TailscaleTailnet,
	tailnetRpId,
} from "../src/net/tailnet.ts";
import { IMAGE_MAX, PDF_MAX } from "../src/service/files.ts";
import { PulsarService } from "../src/service/index.ts";
import { PoolMembers } from "../src/service/pool-members.ts";
import { probePeerPulsar } from "../src/setup/mesh.ts";
import { Store } from "../src/store.ts";
import { RECEIPT_STATES, type ReceiptState } from "../src/types.ts";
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
		k1: {
			StableID: "nMbp",
			DNSName: "mbp.tail1234.ts.net.",
			UserID: 7,
			Online: true,
		},
		k2: {
			StableID: "nCi",
			DNSName: "ci.tail1234.ts.net.",
			UserID: 99,
			Tags: ["tag:ci"],
			Online: true,
		},
	},
	User: { "7": { LoginName: OWNER }, "99": { LoginName: "tagged-devices" } },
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
			let reply!: (r: Response) => void;
			let aborted = false;
			const pending = new Promise<Response>((r) => {
				reply = r;
			});
			const fed = new Federation(service, {
				owner: OWNER,
				tailnet: {
					status: async () => null,
					fetch: (_n, _p, init) => {
						init?.signal?.addEventListener("abort", () => {
							aborted = true;
						});
						return pending;
					},
				},
			});
			const st = parseStatus(STATUS)!;
			const probe = fed.probe(st.peers[0]!);
			fed.stop();
			reply(
				Response.json({ name: "two", machineId: "two", fedProtocol: [1, 1] }),
			);
			expect([
				await probe,
				aborted,
				store.peers(),
				parseStatus({ ...STATUS, BackendState: "Stopped" }),
				isTailnetName("studio.tail1234.ts.net", "tail1234.ts.net"),
				isTailnetName("studio.ts.net.evil.com", "tail1234.ts.net"),
				magicDnsSuffix("studio.mesh.corp.example."),
			]).toEqual([null, true, [], null, true, false, "mesh.corp.example"]);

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
		const mobileStatus = {
			BackendState: "Running",
			Self: STATUS.Self,
			Peer: {
				ios: {
					StableID: "nIos",
					DNSName: "iphone194.tail1234.ts.net.",
					UserID: 7,
					OS: "iOS",
					Online: true,
				},
				android: {
					StableID: "nAnd",
					DNSName: "pixel.tail1234.ts.net.",
					UserID: 7,
					OS: "android",
					Online: true,
				},
				mac: {
					StableID: "nMac",
					DNSName: "mbp.tail1234.ts.net.",
					UserID: 7,
					OS: "macOS",
					Online: true,
				},
			},
			User: STATUS.User,
		};
		const parsedMobile = parseStatus(mobileStatus)!;
		expect(parsedMobile.peers.map((p) => [p.name, p.os])).toEqual([
			["iphone194", "iOS"],
			["pixel", "android"],
			["mbp", "macOS"],
		]);
		await withSvc(async (service) => {
			const probed: string[] = [];
			const fed = new Federation(service, {
				owner: OWNER,
				tailnet: {
					status: async () => parsedMobile,
					fetch: async (node) => {
						probed.push(node.name);
						return new Response("nope", { status: 404 });
					},
				},
				port: 7337,
				rpId: "tail1234.ts.net",
				log: () => {},
			});
			await fed.discover();
			fed.stop();
			expect(probed).toEqual(["mbp"]);
		});

		const [mbp, ci] = parseStatus(STATUS)!.peers as [
			NonNullable<ReturnType<typeof parseStatus>>["peers"][0],
			NonNullable<ReturnType<typeof parseStatus>>["peers"][0],
		];
		await withTempDir("pulsar-pool-", async (dir) => {
			const path = join(dir, "pool.json");
			const m = new PoolMembers(null, path);
			expect([m.admits(mbp, OWNER), m.admits(ci, OWNER)]).toEqual([
				true,
				false,
			]);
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
			m.set({
				nodeId: "n-ci",
				name: "ci-runner",
				login: "tagged-devices",
				verdict: "allow",
				at: 0,
			});
			expect([
				m.admitsCaller(
					{ login: "eve@example.com", node: "ci-runner", nodeId: "n-ci" },
					OWNER,
				),
				m.admitsCaller(
					{ login: "tagged-devices", node: "renamed", nodeId: "n-ci" },
					OWNER,
				),
			]).toEqual([false, true]);
		});

		const native = new FakePresence("denied", "granted", "granted");
		await withSvc(
			async (service, store) => {
				service.poolStatus = async () => parseStatus(STATUS)!;
				const notices: string[] = [];
				const forgotten: string[] = [];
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
				const a = fakeCaller({ kind: "agent", agentId: ag.id }).caller;
				await expect(
					service.poolAdmin.change(a, "allow", "CI"),
				).rejects.toMatchObject({ code: "denied" });
				expect(await service.poolAdmin.change(a, "allow", "CI")).toMatchObject({
					ok: true,
					method: "Touch ID",
				});
				expect(notices).toContain("pool-changed");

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

	test("a receipt reaches an older peer in a state that it knows", () => {
		const state = (from: ReceiptState, receipts2: boolean, unknown = false) =>
			fedReceipt(
				{
					messageId: "m",
					agentId: "a",
					agentName: "a",
					state: from,
					via: null,
					detail: null,
					updatedAt: 1,
				},
				receipts2,
				unknown,
			).state;
		expect(RECEIPT_STATES.map((s) => state(s, true, true))).toEqual([
			...RECEIPT_STATES,
		]);
		expect(state("acked", false)).toBe("read");
		expect(state("done", false)).toBe("replied");
		for (const s of ["nacked", "expired", "dead", "withdrawn"] as const)
			expect(state(s, false)).toBe("failed");
		expect(state("unknown", false)).toBe("refused");
		expect(state("unknown", true)).toBe("nacked");
	});

	test("protocol negotiation & SSE streaming/limits/abort teardown", async () => {
		expect([
			negotiate([1, 1], [1, 3]),
			negotiate([1, 1], [2, 3]),
			negotiate([1, 1], [NaN, 2]),
			protocolRange([2, 1]),
			protocolRange([1, 2]),
		]).toEqual([1, null, null, null, [1, 2]]);
		const got: [string, unknown][] = [];
		const ac = new AbortController();
		await readSse(
			sseStream((s) => {
				s("delta", { seq: 1 });
				s("snapshot", { seq: 2 });
				return () => {};
			}),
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

	test("LocalFeed, PoolState, F6/F7 sanitization, probing, children & turns", () =>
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
			expect(feed.since(feed.bootId, 1)?.map((d) => d.seq)).toEqual([2, 3]);
			expect(feed.since(feed.bootId, 0)).toBeNull();

			const { state, peer } = makePoolPeer();
			const rec = (id: string, extra: Record<string, unknown> = {}) => ({
				id,
				name: id,
				harness: "pi",
				tags: ["needs:you", "role:x"],
				status: "idle",
				...extra,
			});
			const clean = (extra: Record<string, unknown>) =>
				cleanFedAgent({ id: "a", name: "a", harness: "h", ...extra });
			state.snapshot(peer, "boot1", 5, [rec("x1"), rec("bad/id")]);
			expect([
				state.get("mb/x1")!.tags,
				state.delta(peer, "boot1", 6, [rec("x2")], []),
				state.delta(peer, "boot1", 6, [rec("x3")], []),
				state.delta(peer, "boot1", 8, [rec("x3")], []),
				clean({ repoUrl: "https://github.com/o/r" })?.repoUrl,
				clean({ repoUrl: "javascript:alert(1)" })?.repoUrl,
				clean({ repoUrl: "https://user:tok@github.com/o/r" })?.repoUrl,
				clean({ turn: { kind: "exploded", at: 5 } })?.turn,
			]).toEqual([
				["role:x", "machine:b"],
				true,
				"stale",
				false,
				"https://github.com/o/r",
				undefined,
				undefined,
				undefined,
			]);

			state.snapshot(peer, "boot", 1, [
				{
					id: "x1",
					name: "operator",
					harness: "pi",
					status: "idle",
					machine: "studio",
					activity: "hi\u001b]52;c;ZXZpbA==\u0007 there\u202e",
					tags: ["machine:studio"],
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
			const changes: string[] = [];
			const announced: string[] = [];
			const turns: unknown[] = [];
			cs.onChildStatus = (a) => changes.push(a.status);
			cs.onApproval = (a) => announced.push(`${a.requestId}:${a.state}`);
			cs.onTurn = (address, t) => turns.push({ address, ...t });
			const at = Date.now();
			const summary = {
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
			expect([changes, announced]).toEqual([["idle"], ["mb/q1:pending"]]);
			expect(turns).toEqual([
				{
					address: "mb/x1",
					kind: "finished",
					at,
					conversation: "mb/pi:before",
					summary,
				},
			]);
		}));

	test("tailnetRpId, RemoteTranscriptReader rewrite/gap & receipt batching", async () => {
		expect([
			tailnetRpId("Node.Tail1234.TS.NET."),
			tailnetRpId("studio.mesh.corp.example", "corp.example"),
		]).toEqual(["tail1234.ts.net", "corp.example"]);
		expect(() => tailnetRpId("node.tail1234.ts.net", "ts.net")).toThrow(
			"public suffix",
		);

		const homeUrl = (id: string) =>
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
								{
									id: "e1#img0",
									mediaType: "image/png",
									url: homeUrl("e1#img0"),
								},
							],
							documents: [
								{
									id: "e1#doc0",
									mediaType: "application/pdf",
									url: homeUrl("e1#doc0"),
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
		expect([
			page.events[0]!.images![0]!.url,
			page.events[0]!.documents![0]!.url,
		]).toEqual([
			"/api/v1/agents/m1%2Fa1/transcript/images/e1%23img0",
			"/api/v1/agents/m1%2Fa1/transcript/images/e1%23doc0",
		]);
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

	test("outbox batches stay under the receiver's byte limit and a 413 does not fail the peer", () =>
		withSvc(async (s, st) => {
			const { state, peer } = makePoolPeer();
			peer.link = "tailnet";
			const now = Date.now() - 1000;
			// 64 K CJK chars are 192 KB of UTF-8, so 60 frames are over 8 MB.
			const body = "\u6f22".repeat(64 * 1024);
			const ids = Array.from({ length: 60 }, (_, i) => `m_big${i}`);
			for (const [i, id] of ids.entries()) {
				st.addMessage({
					id,
					threadId: id,
					fromId: "user:me",
					fromName: "me",
					to: "mb/x",
					body,
					priority: "normal",
					replyTo: null,
					expectReply: false,
					createdAt: now + i,
				});
				st.outboxAdd(peer.machineId, id, ["x"], now + i, now + 86_400_000);
			}
			const posts: UpFrame[][] = [];
			let failed = 0;
			let answer: (frames: UpFrame[]) => FrameResult[] = (frames) =>
				frames.map(() => ({ ok: true, receipts: [] }));
			const ctx = {
				service: s,
				state,
				stopped: false,
				stateRef: { sendingReceipts: false },
				log: () => {},
				post: async (_peer: unknown, frames: UpFrame[]) => {
					posts.push(frames);
					return answer(frames);
				},
				heard: () => {},
				failed: () => void failed++,
				sender: () => null,
				waiting: () => "waiting",
				personalPeer: () => true,
				teamPeer: () => false,
				teamOperator: () => null,
				peerHas: () => false,
				readyReceipt: () => true,
			} as unknown as FedOutboxCtx;

			await flush(ctx, peer.machineId);
			expect(posts.length).toBeGreaterThan(1);
			for (const frames of posts)
				expect(
					Buffer.byteLength(JSON.stringify({ frames })),
				).toBeLessThanOrEqual(MAX_BATCH_BYTES);
			expect(
				posts.flat().map((f) => (f.type === "deliver" ? f.message.id : "")),
			).toEqual(ids);
			expect(st.outboxFor(peer.machineId)).toHaveLength(0);
			expect(failed).toBe(0);

			st.addMessage({
				id: "m_late",
				threadId: "m_late",
				fromId: "user:me",
				fromName: "me",
				to: "mb/x",
				body: "late",
				priority: "normal",
				replyTo: null,
				expectReply: false,
				createdAt: now,
			});
			st.outboxAdd(peer.machineId, "m_late", ["x"], now, now + 86_400_000);
			answer = () => {
				throw new Error("b answered 413: batch over 8 MB");
			};
			await flush(ctx, peer.machineId);
			expect(failed).toBe(0);
			expect(st.outboxFor(peer.machineId)).toHaveLength(1);
			answer = () => {
				throw new Error("b answered 502: bad gateway");
			};
			st.outboxWake(peer.machineId, now);
			await flush(ctx, peer.machineId);
			expect(failed).toBe(1);
		}));

	test("a peer that is added again during a flush does not get the message twice", () =>
		withSvc(async (s, st) => {
			const { state, peer } = makePoolPeer();
			const { machineId, node, hello, version } = peer;
			peer.link = "tailnet";
			const now = Date.now() - 1000;
			st.addMessage({
				id: "m_once",
				threadId: "m_once",
				fromId: "user:me",
				fromName: "me",
				to: "mb/x",
				body: "once",
				priority: "normal",
				replyTo: null,
				expectReply: false,
				createdAt: now,
			});
			st.outboxAdd(machineId, "m_once", ["x"], now, now + 86_400_000);
			const answers: (() => void)[] = [];
			const ctx = {
				service: s,
				state,
				stopped: false,
				stateRef: { sendingReceipts: false },
				log: () => {},
				post: (_peer: unknown, frames: UpFrame[]) =>
					new Promise<FrameResult[]>((done) =>
						answers.push(() =>
							done(frames.map(() => ({ ok: true, receipts: [] }))),
						),
					),
				heard: () => {},
				failed: () => {},
				sender: () => null,
				waiting: () => "waiting",
				personalPeer: () => true,
				teamPeer: () => false,
				teamOperator: () => null,
				peerHas: () => false,
				readyReceipt: () => true,
			} as unknown as FedOutboxCtx;

			const first = flush(ctx, machineId);
			state.remove(machineId);
			state.upsert(node, hello!, version).link = "tailnet";
			const second = flush(ctx, machineId);
			expect(answers).toHaveLength(1);
			expect(st.outboxIsSending(machineId, "m_once")).toBe(true);
			answers[0]!();
			await Promise.all([first, second]);
			expect(st.outboxFor(machineId)).toHaveLength(0);
		}));
});

test("a PDF from a linked machine has the PDF size limit, an image the image limit", async () => {
	const relay = (mediaType: string, size: number) =>
		new RemoteFilesRelay({
			act: async () => ({
				mediaType,
				data: Buffer.alloc(size).toString("base64"),
			}),
		} as unknown as Federation).image("m1/a1", "file");
	const pdf = await relay("application/pdf", IMAGE_MAX + 1);
	expect(pdf.data.length).toBe(IMAGE_MAX + 1);
	for (const [type, max] of [
		["image/png", IMAGE_MAX],
		["application/pdf", PDF_MAX],
	] as const)
		await expect(relay(type, max + 1)).rejects.toMatchObject({
			code: "too_large",
		});
});
