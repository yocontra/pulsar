import {
	afterAll,
	beforeAll,
	describe,
	expect,
	setDefaultTimeout,
	test,
} from "bun:test";
import { join } from "node:path";
import { parsePi } from "../src/harnesses/pi-transcript.ts";
import type { PushPayload } from "../src/http/wire.ts";
import { createFedHarness, type FedNode } from "./fed-harness.ts";
import { until } from "./helpers.ts";
import { browser, decrypt } from "./push-crypto.ts";

setDefaultTimeout(20_000);
const {
	OWNER,
	USER,
	tailnet,
	startNode: startFed,
	stopAll,
	discoverAll,
	agent: fedAgent,
	rawApi,
	enrollOn,
} = createFedHarness("notify");
interface Node extends FedNode {
	sent: Array<{ headers: Record<string, string>; body: Uint8Array }>;
}
const logs = new Map<string, string>();
const FAILED_LOG = join(
	import.meta.dir,
	"fixtures",
	"turns",
	"pi-failed.jsonl",
);

async function startNode(name: string): Promise<Node> {
	const sent: Node["sent"] = [];
	const n = await startFed(name, {
		service: (dir) => ({
			push: {
				now: () => pushNow,
				keyFile: join(dir, "vapid.json"),
				send: async (_u, init) => {
					sent.push({ headers: init.headers, body: init.body });
					return { status: 201 };
				},
			},
			turns: { graceMs: 30 },
			transcripts: {
				resolve: (a) =>
					logs.get(a.name)
						? {
								source: { kind: "file", path: logs.get(a.name)! },
								parse: parsePi,
							}
						: null,
			},
		}),
	});
	n.service.registry.idleSettleMs = 20;
	return Object.assign(n, { sent });
}

let pushNow = Date.UTC(2026, 0, 1, 2);
let a: Node;
let b: Node;
const closers: Array<() => void> = [];
const phone = browser();
const decryptSent = (i: number) =>
	JSON.parse(
		decrypt(Buffer.from(a.sent[i]!.body), phone.priv, phone.auth).toString(),
	) as PushPayload & { ref: string };

beforeAll(async () => {
	tailnet.add("phone");
	[a, b] = await Promise.all([startNode("a"), startNode("b")]);
	closers.push(
		fedAgent(b, { name: "builder", project: "api", cwd: "/work/api" }).close,
		fedAgent(b, { name: "bystander", project: "api", cwd: "/work/api" }).close,
	);
	await discoverAll();
	await until(() => a.service.registry.remoteAgents().length === 2, 5000);
	a.service.push.subscribe(USER, {
		endpoint: "https://web.push.apple.com/phone",
		keys: phone.keys,
	});
	a.service.push.settings(USER, {
		endpoint: "https://web.push.apple.com/phone",
		turns: "notify",
		policy: { quiet: false },
	});
	expect(a.sent).toHaveLength(0);
	a.sent.length = 0;
});

afterAll(async () => {
	for (const c of closers) c();
	await stopAll();
});

const addressOn = (n: Node, name: string) =>
	n.service.registry.remoteAgents().find((x) => x.name.startsWith(name))!.id;

describe("finish and fail notifications across machines", () => {
	test("finish and failure on B reach subscribed phone on A only for interested agent", async () => {
		const [target, bystander] = [
			addressOn(a, "builder"),
			addressOn(a, "bystander"),
		];
		expect(
			(
				await rawApi("a", "/send", {
					method: "POST",
					body: JSON.stringify({ ids: [target], body: "ship it" }),
				})
			).status,
		).toBe(200);
		expect([
			a.service.interest.has(target),
			a.service.interest.has(bystander),
		]).toEqual([true, false]);

		const home = (name: string) =>
			b.service.registry.live().find((x) => x.name === name)!;
		for (const name of ["builder", "bystander"]) {
			b.service.registry.setStatus(home(name), "busy");
			b.service.registry.setStatus(home(name), "idle");
		}
		await until(
			() =>
				Boolean(
					a.service.store.one(
						"SELECT 1 FROM operator_push_queue WHERE delivered=0",
					),
				),
			5000,
		);
		pushNow += 60000;
		await a.service.push.queue.tick();
		await new Promise((r) => setTimeout(r, 200));
		expect([a.sent.length, b.sent.length]).toEqual([1, 0]);
		const p1 = decryptSent(0);
		expect(p1).toMatchObject({
			kind: "finished",
			title: "builder on b finished",
			tag: `agent:${p1.ref}`,
			url: `/#/a/${encodeURIComponent(target)}`,
		});
		expect(a.sent[0]!.headers.Topic).toBe(p1.ref);
		expect(await (await rawApi("a", `/push/turns/${p1.ref}`)).json()).toEqual({
			agentId: target,
		});

		a.sent.length = 0;
		const builder = home("builder");
		logs.set("builder", FAILED_LOG);
		b.service.registry.setStatus(builder, "busy");
		b.service.registry.setStatus(builder, "idle");
		await until(
			() =>
				Boolean(
					a.service.store.one(
						"SELECT 1 FROM operator_push_queue WHERE delivered=0",
					),
				),
			5000,
		);
		pushNow += 60000;
		await a.service.push.queue.tick();
		const p2 = decryptSent(0);
		expect(p2).toMatchObject({
			kind: "failed",
			title: "builder on b stopped with an error",
			body: "The model service is rate limiting requests. · api",
		});
		expect(
			a.service.push.turnAgent(
				{ kind: "human", login: OWNER, node: "phone" },
				p2.ref,
			),
		).toEqual({ agentId: target });
		expect(a.sent[0]!.headers.Topic).toBe(p2.ref);
	});
});

test("a federated question survives a disconnect and a delivered question stays silent on reconnect", async () => {
	const endpoint = "https://web.push.apple.com/phone";
	a.service.push.settings(USER, {
		endpoint,
		policy: { categories: { finished: false, failed: false } },
	});
	a.sent.length = 0;
	await enrollOn(b);
	const controller = new AbortController();
	const ask = (name: string, ref: string) => {
		const agent = b.service.registry
			.live()
			.find((agent) => agent.name === name)!;
		void b.service.approvals.ask(
			{
				principal: { kind: "agent", agentId: agent.id },
				closed: controller.signal,
				emit() {},
			},
			{
				ref,
				kind: "select",
				tool: "ui.select",
				input: {},
				prompt: {
					kind: "select",
					title: "Continue?",
					options: [{ label: "Yes" }],
				},
				sessionRules: null,
				timeoutMs: null,
			},
		);
		return b.service.approvals.pendingFor(agent.id)[0]!.requestId;
	};
	const queued = (key: string, delivered: number) =>
		!!a.store.one(
			"SELECT 1 FROM operator_push_queue WHERE item=? AND delivered=?",
			`approval:${b.service.machineId}/${key}`,
			delivered,
		);
	try {
		const first = ask("builder", "first");
		await until(() => queued(first, 0), 5000);
		pushNow += 60000;
		await a.service.push.queue.tick();
		expect(decryptSent(0)).toMatchObject({
			kind: "approval",
			id: `${b.service.machineId}/${first}`,
			interaction: true,
		});
		const held = ask("bystander", "held");
		await until(() => queued(held, 0), 5000);
		tailnet.partition("a", "b");
		await until(
			() => a.fed.machine(b.service.machineId)?.link === "daemon-down",
			5000,
		);
		pushNow += 60000;
		await a.service.push.queue.tick();
		expect(a.sent).toHaveLength(1);
		tailnet.heal("a", "b");
		await until(
			() =>
				a.fed.machine(b.service.machineId)?.link === "tailnet" &&
				a.service.app.views.attention().items.length === 2,
			5000,
		);
		await a.service.push.queue.tick();
		await until(() => a.sent.length === 2, 1000);
		expect(decryptSent(1)).toMatchObject({
			kind: "approval",
			id: `${b.service.machineId}/${held}`,
			interaction: true,
		});
		pushNow += 60000;
		await a.service.push.queue.tick();
		expect(a.sent).toHaveLength(2);
	} finally {
		tailnet.heal("a", "b");
		controller.abort();
	}
});
