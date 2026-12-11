import {
	afterAll,
	beforeAll,
	describe,
	expect,
	setDefaultTimeout,
	spyOn,
	test,
} from "bun:test";
import { HostedWrites } from "../src/hosted/writes.ts";
import { actDigest } from "../src/service/acting.ts";
import type { Principal } from "../src/service/caller.ts";
import { createFedHarness, type FedNode as Node } from "./fed-harness.ts";
import { errorCodeOf as code, until } from "./helpers.ts";
import type { SoftAuthenticator } from "./webauthn.ts";

setDefaultTimeout(20_000);

const {
	OWNER,
	USER,
	VERIFIED,
	tailnet,
	originOf,
	startNode,
	stopAll,
	discoverAll,
	agent,
	enrollOn,
	rawApi,
} = createFedHarness("acting");
const calls = new Map<
	string,
	{ op: string; agent: string | null; params: unknown }[]
>();

function dummyHandlers(n: Node) {
	const got: { op: string; agent: string | null; params: unknown }[] = [];
	calls.set(n.name, got);
	n.service.git.off();
	for (const op of ["git.commit", "agents.launch"] as const) {
		n.service.acting.unregister(op);
		n.service.acting.register(op, async ({ user, agent, params }) => {
			expect(user.verified).toBe(true);
			got.push({ op, agent, params });
			return { done: op };
		});
	}
}
const auditOps = (n: Node, op: string) =>
	n.store.db
		.prepare("SELECT principal, ok, detail FROM audit WHERE op = ? ORDER BY id")
		.all(op) as { principal: string; ok: number; detail: string | null }[];

let home: Node;
let relay: Node;
let homeAgent: string;
let relayAgent: string;
let phone: SoftAuthenticator;

beforeAll(async () => {
	tailnet.add("phone");
	home = await startNode("home");
	relay = await startNode("relay");
	dummyHandlers(home);
	dummyHandlers(relay);
	homeAgent = agent(home, "hotel").agent.id;
	relayAgent = agent(relay, "romeo").agent.id;
	await discoverAll();
	await until(
		() =>
			relay.service.registry.find(`${home.service.machineId}/${homeAgent}`) !==
			undefined,
		5000,
	);
	phone = await enrollOn(home);
});
afterAll(stopAll);

test("local acting enforces passkey session, ACLs, machine targets, missing/failing ops & audit", async () => {
	const acting = relay.service.acting;
	const target = { agent: relayAgent };
	expect(await code(acting.run(USER, "git.commit", target, { m: 1 }))).toBe(
		"session_required",
	);
	expect(await acting.run(VERIFIED, "git.commit", target, { m: 1 })).toEqual({
		done: "git.commit",
	});
	expect(calls.get("relay")!.at(-1)).toEqual({
		op: "git.commit",
		agent: relayAgent,
		params: { m: 1 },
	});
	expect(auditOps(relay, "git.commit").at(-1)).toMatchObject({
		principal: `human:${OWNER}@phone`,
		ok: 1,
	});

	for (const p of [
		{ kind: "agent", agentId: relayAgent },
		{ kind: "terminal" },
	] as Principal[])
		expect(await code(acting.run(p, "git.commit", target, {}))).toBe(
			"forbidden",
		);

	for (const machine of [null, relay.service.machineId, "relay"]) {
		await acting.run(VERIFIED, "agents.launch", { machine }, { cwd: "/w" });
		expect(calls.get("relay")!.at(-1)).toEqual({
			op: "agents.launch",
			agent: null,
			params: { cwd: "/w" },
		});
	}

	expect(await code(acting.run(VERIFIED, "git.push", target, {}))).toBe(
		"unsupported",
	);
	expect(
		await code(acting.run(VERIFIED, "git.commit", { agent: "pi:nope" }, {})),
	).toBe("not_found");
	expect(auditOps(relay, "git.push").at(-1)).toMatchObject({ ok: 0 });

	const off = relay.service.acting.register("git.pr", async () => {
		throw new Error("gh: not logged in");
	});
	try {
		expect(await code(acting.run(VERIFIED, "git.pr", target, {}))).toBe(
			"gh: not logged in",
		);
		const row = auditOps(relay, "git.pr").at(-1)!;
		expect([row.ok, row.detail?.includes("not logged in")]).toEqual([0, true]);
	} finally {
		off();
	}
});

describe("cross-node acting & WebAuthn proofs", () => {
	const address = () => `${home.service.machineId}/${homeAgent}`;
	async function sign(
		op: "git.commit" | "agents.launch" | "hosted.write",
		target: { agent?: string; machine?: string },
		params: unknown,
	) {
		const options = (await relay.service.acting.options(
			USER,
			op,
			target,
			params,
		)) as { challenge: string };
		return phone.assert(options, { origin: originOf("relay") });
	}

	test("relays verified agent, machine & hosted write ops, and relays options HTTP", async () => {
		const params = { message: "fix", files: ["a.ts"] };
		const assertion = await sign("git.commit", { agent: address() }, params);
		expect(
			await relay.service.acting.run(
				USER,
				"git.commit",
				{ agent: address() },
				params,
				assertion,
			),
		).toEqual({ done: "git.commit" });
		expect(calls.get("home")!.at(-1)).toEqual({
			op: "git.commit",
			agent: homeAgent,
			params,
		});
		const relayed = auditOps(home, "git.commit.relayed").at(-1)!;
		expect(relayed.principal).toBe(`human:${OWNER}@phone`);
		expect(JSON.parse(relayed.detail!)).toEqual({
			device: "iPhone",
			via: "relay",
		});
		expect(auditOps(home, "git.commit").at(-1)).toMatchObject({ ok: 1 });

		const mAssert = await sign("agents.launch", { machine: "home" }, { h: 1 });
		await relay.service.acting.run(
			USER,
			"agents.launch",
			{ machine: "home" },
			{ h: 1 },
			mAssert,
		);
		expect(calls.get("home")!.at(-1)).toEqual({
			op: "agents.launch",
			agent: null,
			params: { h: 1 },
		});

		const mockObs = (id: string) => [
			{
				provider: "copilot" as const,
				state: "ready" as const,
				observedAt: Date.now(),
				detail: null,
				tasks: [
					{
						id,
						title: "Hosted task",
						status: "queued",
						context: null,
						url: null,
						updatedAt: null,
					},
				],
			},
		];
		const homeRead = spyOn(home.service.hosted, "observe").mockResolvedValue(
			mockObs("cloud-1"),
		);
		const relayRead = spyOn(relay.service.hosted, "observe").mockResolvedValue(
			mockObs("cloud-1"),
		);
		let writesOnHome = 0;
		const writes = new HostedWrites(home.store, async () => async () => {
			writesOnHome++;
			return { state: "accepted", id: "cloud-2" };
		});
		home.service.acting.unregister("hosted.write");
		const unreg = home.service.acting.register(
			"hosted.write",
			({ user, params: p }) => writes.run(user.login, p),
		);
		try {
			const rep = await relay.service.hostedTasks(USER);
			expect(rep.tasks).toHaveLength(1);
			expect(rep.tasks[0]?.sources).toEqual([
				{ machineId: relay.service.machineId, state: "reachable" },
				{ machineId: home.service.machineId, state: "reachable" },
			]);
			const hTarget = { machine: home.service.machineId };
			const hParams = {
				provider: "copilot",
				action: "create",
				repo: "example/repo",
				prompt: "Synthetic task",
				nonce: crypto.randomUUID(),
			};
			const hAssert = await sign("hosted.write", hTarget, hParams);
			expect(
				await relay.service.acting.run(
					USER,
					"hosted.write",
					hTarget,
					hParams,
					hAssert,
				),
			).toEqual({ state: "accepted", id: "cloud-2" });
			expect(writesOnHome).toBe(1);
			expect(auditOps(home, "hosted.write.relayed").at(-1)).toMatchObject({
				ok: 1,
			});
		} finally {
			homeRead.mockRestore();
			relayRead.mockRestore();
			unreg();
		}

		const res = await rawApi("relay", "/acting/options", {
			method: "POST",
			body: JSON.stringify({
				op: "git.commit",
				agent: address(),
				params: { message: "x" },
			}),
		});
		expect(res.status).toBe(200);
		expect(
			typeof ((await res.json()) as { challenge?: string }).challenge,
		).toBe("string");
		expect(
			(
				await rawApi("relay", "/acting/options", {
					method: "POST",
					body: JSON.stringify({ op: "git.commit", agent: relayAgent }),
				})
			).status,
		).toBe(400);
	});

	test("blocks unasserted/tampered/replayed requests, forged /fed frames & canonicalizes actDigest", async () => {
		const before = calls.get("home")!.length;
		const run = (
			op: "git.commit" | "agents.launch",
			target: { agent?: string; machine?: string },
			params: unknown,
			assertion?: unknown,
		) =>
			code(
				relay.service.acting.run(
					op === "git.commit" && !assertion ? VERIFIED : USER,
					op,
					target,
					params,
					assertion,
				),
			);
		expect(await run("git.commit", { agent: address() }, {})).toBe(
			"session_required",
		);
		const a1 = await sign(
			"git.commit",
			{ agent: address() },
			{ message: "ok" },
		);
		expect(
			await run("git.commit", { agent: address() }, { message: "evil" }, a1),
		).toBe("bad_assertion");
		const a2 = await sign("agents.launch", { machine: "home" }, {});
		expect(await run("git.commit", { agent: address() }, {}, a2)).toBe(
			"bad_assertion",
		);
		const a3 = await sign("git.commit", { agent: address() }, { n: 1 });
		expect(await run("git.commit", { agent: address() }, { n: 1 }, a3)).toBe(
			"ok",
		);
		expect(await run("git.commit", { agent: address() }, { n: 1 }, a3)).toBe(
			"bad_assertion",
		);
		expect(calls.get("home")!.length).toBe(before + 1);

		const peer = relay.fed.state.peers.get(home.service.machineId)!;
		const frame = (as: object, op = "acting.run", name = "git.commit") =>
			relay.fed.post(peer, [
				{
					type: "act",
					as: as as never,
					action: {
						op: op as never,
						name,
						agent: homeAgent,
						params: {},
						...(op === "acting.run" ? { assertion: {} } : {}),
					},
				},
			]);
		expect(
			(
				await frame({
					kind: "user",
					login: OWNER,
					node: "relay",
					verified: true,
				})
			)[0],
		).toMatchObject({ ok: false, code: "bad_assertion" });
		for (const bad of [
			{ kind: "user", login: "eve@example.com", node: "relay" },
			{ kind: "agent", node: "relay" },
			{ kind: "operator", node: "relay" },
		])
			expect((await frame(bad))[0]).toMatchObject({
				ok: false,
				code: "forbidden",
			});
		expect(
			(
				await frame(
					{ kind: "user", login: OWNER, node: "relay" },
					"acting.options",
					"shutdown",
				)
			)[0],
		).toMatchObject({ ok: false, code: "bad_request" });
		expect(calls.get("home")!.length).toBe(before + 1);

		expect(actDigest({ a: 1, b: [2, { c: 3, d: 4 }] })).toBe(
			actDigest({ b: [2, { d: 4, c: 3 }], a: 1 }),
		);
		expect(actDigest({ a: 1 })).not.toBe(actDigest({ a: 2 }));
	});
});
