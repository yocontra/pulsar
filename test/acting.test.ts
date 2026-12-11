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
	} = createFedHarness("acting"),
	calls = new Map<
		string,
		{ op: string; agent: string | null; params: unknown }[]
	>(),
	auditOps = (n: Node, op: string) =>
		n.store.db
			.prepare(
				"SELECT principal, ok, detail FROM audit WHERE op = ? ORDER BY id",
			)
			.all(op) as {
			principal: string;
			ok: number;
			detail: string | null;
		}[];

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

let home: Node,
	relay: Node,
	homeAgent: string,
	relayAgent: string,
	phone: SoftAuthenticator;
beforeAll(async () => {
	tailnet.add("phone");
	[home, relay] = await Promise.all([startNode("home"), startNode("relay")]);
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
	const acting = relay.service.acting,
		target = { agent: relayAgent };
	expect([
		await code(acting.run(USER, "git.commit", target, { m: 1 })),
		await acting.run(VERIFIED, "git.commit", target, { m: 1 }),
	]).toEqual(["session_required", { done: "git.commit" }]);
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
	for (const machine of [null, "relay"]) {
		await acting.run(VERIFIED, "agents.launch", { machine }, { cwd: "/w" });
		expect(calls.get("relay")!.at(-1)).toEqual({
			op: "agents.launch",
			agent: null,
			params: { cwd: "/w" },
		});
	}
	expect([
		await code(acting.run(VERIFIED, "git.push", target, {})),
		await code(acting.run(VERIFIED, "git.commit", { agent: "pi:nope" }, {})),
		auditOps(relay, "git.push").at(-1)?.ok,
	]).toEqual(["unsupported", "not_found", 0]);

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
	const address = () => `${home.service.machineId}/${homeAgent}`,
		sign = async (
			op: "git.commit" | "agents.launch" | "hosted.write",
			target: { agent?: string; machine?: string },
			params: unknown,
		) => {
			const opts = (await relay.service.acting.options(
				USER,
				op,
				target,
				params,
			)) as { challenge: string };
			return phone.assert(opts, { origin: originOf("relay") });
		};

	test("relays verified agent, machine & hosted write ops, and relays options HTTP", async () => {
		const params = { message: "fix", files: ["a.ts"] },
			assertion = await sign("git.commit", { agent: address() }, params);
		expect(
			await relay.service.acting.run(
				USER,
				"git.commit",
				{ agent: address() },
				params,
				assertion,
			),
		).toEqual({
			done: "git.commit",
		});
		const relayed = auditOps(home, "git.commit.relayed").at(-1)!;
		expect([
			calls.get("home")!.at(-1),
			relayed.principal,
			JSON.parse(relayed.detail!),
			auditOps(home, "git.commit").at(-1)?.ok,
		]).toEqual([
			{ op: "git.commit", agent: homeAgent, params },
			`human:${OWNER}@phone`,
			{ device: "iPhone", via: "relay" },
			1,
		]);

		const obs = [
				{
					provider: "copilot" as const,
					state: "ready" as const,
					observedAt: Date.now(),
					detail: null,
					tasks: [
						{
							id: "cloud-1",
							title: "Hosted",
							status: "queued",
							context: null,
							url: null,
							updatedAt: null,
						},
					],
				},
			],
			homeRead = spyOn(home.service.hosted, "observe").mockResolvedValue(obs),
			relayRead = spyOn(relay.service.hosted, "observe").mockResolvedValue(obs);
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
			expect([rep.tasks.length, rep.tasks[0]?.sources]).toEqual([
				1,
				[
					{ machineId: relay.service.machineId, state: "reachable" },
					{ machineId: home.service.machineId, state: "reachable" },
				],
			]);
			const hTarget = { machine: home.service.machineId },
				hParams = {
					provider: "copilot",
					action: "create",
					repo: "example/repo",
					prompt: "Synthetic task",
					nonce: crypto.randomUUID(),
				};
			expect(
				await relay.service.acting.run(
					USER,
					"hosted.write",
					hTarget,
					hParams,
					await sign("hosted.write", hTarget, hParams),
				),
			).toEqual({ state: "accepted", id: "cloud-2" });
			expect([
				writesOnHome,
				auditOps(home, "hosted.write.relayed").at(-1)?.ok,
			]).toEqual([1, 1]);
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
		expect([
			res.status,
			typeof ((await res.json()) as { challenge?: string }).challenge,
			(
				await rawApi("relay", "/acting/options", {
					method: "POST",
					body: JSON.stringify({ op: "git.commit", agent: relayAgent }),
				})
			).status,
		]).toEqual([200, "string", 400]);
	});

	test("blocks unasserted/tampered/replayed requests, forged /fed frames & canonicalizes actDigest", async () => {
		const before = calls.get("home")!.length,
			run = (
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
				),
			a1 = await sign("git.commit", { agent: address() }, { message: "ok" }),
			a3 = await sign("git.commit", { agent: address() }, { n: 1 });
		expect([
			await run("git.commit", { agent: address() }, {}),
			await run("git.commit", { agent: address() }, { message: "evil" }, a1),
			await run(
				"git.commit",
				{ agent: address() },
				{},
				await sign("agents.launch", { machine: "home" }, {}),
			),
			await run("git.commit", { agent: address() }, { n: 1 }, a3),
			await run("git.commit", { agent: address() }, { n: 1 }, a3),
		]).toEqual([
			"session_required",
			"bad_assertion",
			"bad_assertion",
			"ok",
			"bad_assertion",
		]);

		const peer = relay.fed.state.peers.get(home.service.machineId)!,
			frame = (as: object, op = "acting.run", name = "git.commit") =>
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
		).toMatchObject({
			ok: false,
			code: "bad_assertion",
		});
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
		).toMatchObject({
			ok: false,
			code: "bad_request",
		});
		expect([
			calls.get("home")!.length,
			actDigest({ a: 1, b: [2, { c: 3, d: 4 }] }) ===
				actDigest({ b: [2, { d: 4, c: 3 }], a: 1 }),
			actDigest({ a: 1 }) !== actDigest({ a: 2 }),
		]).toEqual([before + 1, true, true]);
	});
});
