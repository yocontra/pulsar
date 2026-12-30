import { describe, expect, test } from "bun:test";
import { ACTING_OPS } from "../src/http/wire/acting.ts";
import { observedAgent } from "../src/service/child-status.ts";
import {
	ALL_OPS,
	authorize,
	authorizeForwarded,
	type Caller,
	FED_OPS,
	HTTP_OPS,
	type Op,
	type Principal,
	PulsarService,
} from "../src/service/index.ts";
import { Waiters } from "../src/service/waiters.ts";
import { Store } from "../src/store.ts";
import type {
	DeliveredMessage,
	Message,
	PublicAgent,
	Receipt,
} from "../src/types.ts";
import {
	agentClient,
	operator,
	registration,
	rejectionOf,
	startDaemon,
	until,
} from "./helpers.ts";

type SendResult = { message: Message; receipts: Receipt[] };
function fakeCaller(principal: Principal = { kind: "terminal" }) {
	const ac = new AbortController();
	return {
		caller: { principal, closed: ac.signal, emit() {} } as Caller,
		close: () => ac.abort(),
	};
}
function errorCode(fn: () => void): string | null {
	try {
		fn();
		return null;
	} catch (e) {
		return (e as { code?: string }).code ?? "thrown";
	}
}
const joinAgent = (service: PulsarService, sessionId: string) => {
	const c = fakeCaller();
	service.attach(c.caller);
	const reg = registration({ harness: "cursor", role: "mcp", sessionId });
	return { ...c, reg, agent: service.registerAgent(c.caller, reg) };
};

describe("authorize matrix", () => {
	const principals: Record<Principal["kind"], Principal> = {
			agent: { kind: "agent", agentId: "pi:s1" },
			terminal: { kind: "terminal" },
			human: { kind: "human", login: "me@example.com", node: "phone" },
			peer: { kind: "peer", machineId: "m-2", node: "studio" },
		},
		agentOnly = new Set<Op>(
			"native.hook.collect native.hook.continue acp.children pi.child acp.history acp.notice acp.usage.turn acp.pi.steer acp.steer claude.subagent.bind acp.tool.bind kimi.send.confirm claude.turn.observe claude.subagent.collect claude.subagent.confirm approval.request interaction.ask interaction.local whoami set_identity set_status ack nack msg.ack msg.done msg.nack resume_key harness_name interrupt_result wake_result control_result".split(
				" ",
			) as Op[],
		),
		acting = new Set<Op>(ACTING_OPS),
		fedOps = new Set<Op>(FED_OPS),
		userOps = new Set<Op>([
			..."approve passkeys.register passkeys.list passkeys.remove push.subscribe hello status list send tree agents facets search attention recent receipts subscribe transcript.read agents.inspect stop lookup acting.options hosted usage diagnostics manage_agent scripts.list profiles.list profiles.save profiles.delete settings.control_policy checkpoints.list git.why fleet.status terminal.io agent.attach_info rooms.list rooms.get rooms.create rooms.post rooms.join rooms.leave rooms.pin rooms.archive rooms.committee rooms.advisor forges.issues git.suggest settings.integrations.read lanes.list lanes.get schedules.list schedules.get schedules.runs watchers.list watchers.get watchers.runs workflows.list workflows.runs hitl.list hitl.get guardrails.list".split(
				" ",
			),
			...ACTING_OPS,
		] as Op[]),
		expected = (kind: Principal["kind"], op: Op): string | null => {
			if (
				(op === "approve" ||
					op === "hosted" ||
					acting.has(op) ||
					op === "acting.options") &&
				kind !== "human"
			)
				return "forbidden";
			if (kind === "peer") return fedOps.has(op) ? null : "forbidden";
			if (fedOps.has(op)) return "forbidden";
			if (kind === "human")
				return !userOps.has(op)
					? "forbidden"
					: op === "stop" || op === "passkeys.remove" || acting.has(op)
						? "session_required"
						: null;
			if (
				kind === "agent" &&
				"transcript.read stop shutdown passkeys.register push.subscribe presence.word sensitive.open scripts.exec agent.yolo remote_mcp.list remote_mcp.create remote_mcp.pair remote_mcp.revoke plugins.list plugins.enable plugins.disable plugins.ui plugins.reload"
					.split(" ")
					.includes(op)
			)
				return "forbidden";
			if (kind === "terminal" && op === "passkeys.register") return "forbidden";
			if (kind === "terminal" && agentOnly.has(op)) return "not_registered";
			return null;
		};

	test.each(Object.keys(principals) as Principal["kind"][])(
		"%s × ALL_OPS",
		(kind) => {
			for (const op of ALL_OPS)
				expect(errorCode(() => authorize(principals[kind], op))).toBe(
					expected(kind, op),
				);
		},
	);

	test("target ACLs, forwarded auth & HTTP_OPS rejection", async () => {
		const chk = (p: Principal, op: Op, target?: string) =>
				errorCode(() => authorize(p, op, target)),
			verified = { ...principals.human, verified: true } as Principal;
		expect([
			chk(principals.agent, "transcript.read", "pi:s1"),
			chk(principals.agent, "transcript.read", "pi:s2"),
			chk(principals.human, "stop", "pi:s2"),
			chk(verified, "stop", "pi:s2"),
			errorCode(() =>
				authorizeForwarded(principals.peer, verified, "stop", "pi:s2"),
			),
			errorCode(() =>
				authorizeForwarded(principals.peer, principals.agent, "stop", "pi:s2"),
			),
		]).toEqual([
			null,
			"forbidden",
			"session_required",
			null,
			null,
			"forbidden",
		]);
		expect(() => authorize({ kind: "terminal" }, "whoami")).toThrow(
			"this connection has not said hello",
		);

		const store = new Store(":memory:"),
			service = new PulsarService({ store, scan: false, machine: "t" }),
			{ caller: term } = fakeCaller(),
			{ caller: peer } = fakeCaller(principals.peer);
		service.attach(term);
		service.attach(peer);
		for (const op of HTTP_OPS)
			await expect(service.handle(term, op, {})).rejects.toMatchObject({
				code: "unknown_method",
			});
		await expect(service.handle(peer, "list", {})).rejects.toMatchObject({
			code: "forbidden",
		});
		store.close();
	});
});

test("waiters, borrow & shutdown", async () => {
	const waiters = new Waiters(),
		a = fakeCaller(),
		pa = waiters.add(a.caller, "x", "message", undefined, 5000);
	a.close();
	expect([await pa, waiters.size]).toEqual([{ event: "closed" }, 0]);

	const store = new Store(":memory:"),
		service = new PulsarService({ store, scan: false, machine: "t" });
	try {
		const { caller: c1 } = fakeCaller(),
			parent = service.registerAgent(
				c1,
				registration({ harness: "omp", sessionId: "live" }),
			),
			child = observedAgent(parent, {
				key: "omp-child:task",
				name: "task",
				status: "busy",
				ompRootId: "omp:conversation",
			}),
			childWait = service.waiters.add(
				c1,
				parent.id,
				"idle",
				child.id,
				5000,
				child,
			);
		expect(service.waiters.childParents()).toEqual(new Set([parent.id]));
		service.waiters.resolveChildrenGone("omp:conversation");
		service.registry.markGone(parent);
		expect(await childWait).toMatchObject({
			event: "gone",
			agent: { id: child.id, status: "gone" },
		});

		const main = joinAgent(service, "pull-1"),
			shell = fakeCaller();
		service.attach(shell.caller);
		service.borrowAgent(shell.caller, { ...main.reg, role: "cli" });
		const pendingBorrow = service.handle(shell.caller, "wait", {
			timeoutSeconds: 30,
		});
		shell.close();
		expect(await pendingBorrow).toEqual({ event: "closed" });
		const op = fakeCaller();
		service.attach(op.caller);
		const sent = (await service.handle(op.caller, "send", {
			to: "agent:cursor:pull-1",
			body: "still there?",
		})) as SendResult;
		expect([
			sent.receipts[0]!.state,
			(
				(await service.handle(main.caller, "inbox", {})) as {
					messages: DeliveredMessage[];
				}
			).messages.map((m) => m.body),
		]).toEqual(["queued", ["still there?"]]);

		const { caller: c2 } = fakeCaller(),
			pendingStop = service.handle(c2, "wait", { timeoutSeconds: 60 });
		service.stop();
		expect(await pendingStop).toEqual({ event: "closed" });
	} finally {
		service.stop();
		store.close();
	}
});

test("daemon serviceMode refuses shutdown; machine tags stick and follow rename", async () => {
	const { daemon, cleanup } = await startDaemon({
			machine: "TestBox",
			serviceMode: true,
		}),
		clients: Array<{ close: () => void }> = [];
	try {
		const op = await operator();
		clients.push(op);
		expect((await rejectionOf(op.call("shutdown"))).message).toMatch(/service/);
		const a = await agentClient(
			registration({ project: "apparish", sessionId: "keep-m" }),
		);
		clients.push(a.client);
		expect(a.agent.tags).toContain("machine:testbox");
		const r = await a.client.call<{ agent: PublicAgent }>("set_identity", {
			tagsAdd: ["machine:elsewhere", "role:reviewer"],
			tagsRemove: ["machine:testbox"],
		});
		expect([
			r.agent.tags.filter((t) => t.startsWith("machine:")),
			r.agent.tags.includes("role:reviewer"),
		]).toEqual([["machine:testbox"], true]);
		daemon.service.registry.setMachine("studio");
		const [found] = await op.call<PublicAgent[]>("list", {
			selector: "machine=studio",
		});
		expect(found?.tags).toContain("machine:studio");
		await until(() => daemon.live()[0]?.machine === "studio");
	} finally {
		for (const c of clients) c.close();
		await daemon.stop();
		cleanup();
	}
});
