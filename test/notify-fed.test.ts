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

/**
 * Finish/fail notifications across machines: the phone's subscription is on
 * node A (the node that served its app); the agent runs on node B. B decides
 * the turn and shares it in its agent feed; A notifies because the operator
 * messaged that agent through A. No app stream is open on either node (the
 * phone is asleep).
 */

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
} = createFedHarness("notify");

interface Node extends FedNode {
	sent: Array<{ headers: Record<string, string>; body: Uint8Array }>;
}

/** Session logs on B by agent name (a failed turn reads one). */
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
				keyFile: join(dir, "vapid.json"),
				send: async (_url, init) => {
					sent.push({ headers: init.headers, body: init.body });
					return { status: 201 };
				},
			},
			turns: { graceMs: 30 },
			transcripts: {
				resolve: (a) => {
					const path = logs.get(a.name);
					return path
						? { source: { kind: "file", path }, parse: parsePi }
						: null;
				},
			},
		}),
	});
	n.service.registry.idleSettleMs = 20;
	return Object.assign(n, { sent });
}

let a: Node;
let b: Node;
const closers: Array<() => void> = [];
const phone = browser();

beforeAll(async () => {
	tailnet.add("phone");
	a = await startNode("a");
	b = await startNode("b");
	const x = fedAgent(b, { name: "builder", project: "api", cwd: "/work/api" });
	const y = fedAgent(b, {
		name: "bystander",
		project: "api",
		cwd: "/work/api",
	});
	closers.push(x.close, y.close);
	await discoverAll();
	await until(() => a.service.registry.remoteAgents().length === 2, 5000);
	// The phone subscribed on A (the app A served).
	a.service.push.subscribe(USER, {
		endpoint: "https://web.push.apple.com/phone",
		keys: phone.keys,
	});
	// Its app sent the device's choice: "Notifications only".
	a.service.push.settings(USER, {
		endpoint: "https://web.push.apple.com/phone",
		turns: "notify",
	});
	await until(() => a.sent.length >= 1, 2000); // "notifications turned on"
	await new Promise((r) => setTimeout(r, 30));
	a.sent.length = 0;
});

afterAll(async () => {
	for (const c of closers) c();
	await stopAll();
});

const addressOn = (n: Node, name: string) =>
	n.service.registry.remoteAgents().find((x) => x.name.startsWith(name))!.id;

describe("finish and fail notifications across machines", () => {
	test("a finish on B reaches the phone subscribed on A, for the agent the operator messaged through A", async () => {
		const target = addressOn(a, "builder");
		const bystander = addressOn(a, "bystander");
		expect(target).toContain("/");
		// The operator messages the agent from A's app.
		const res = await rawApi("a", "/send", {
			method: "POST",
			body: JSON.stringify({ ids: [target], body: "ship it" }),
		});
		expect(res.status).toBe(200);
		expect(a.service.interest.has(target)).toBe(true);
		expect(a.service.interest.has(bystander)).toBe(false);

		// Both agents on B work, then end their turns.
		const home = (name: string) =>
			b.service.registry.live().find((x) => x.name === name)!;
		for (const name of ["builder", "bystander"]) {
			b.service.registry.setStatus(home(name), "busy");
			b.service.registry.setStatus(home(name), "idle");
		}
		await until(() => a.sent.length >= 1, 5000);
		await new Promise((r) => setTimeout(r, 300));
		// One push, for the agent the operator cares about; B has no subscription.
		expect(a.sent).toHaveLength(1);
		expect(b.sent).toHaveLength(0);
		const payload = JSON.parse(
			decrypt(Buffer.from(a.sent[0]!.body), phone.priv, phone.auth).toString(),
		) as PushPayload & { ref: string };
		// The agent's name and machine (a pool), and a link to it through A.
		expect(payload).toMatchObject({
			kind: "finished",
			title: "builder on b finished",
			tag: `agent:${payload.ref}`,
			url: `/#/a/${encodeURIComponent(target)}`,
		});
		expect(a.sent[0]!.headers.Topic).toBe(payload.ref);
		// Tapping it on the phone opens the agent on B, through A.
		const opened = await rawApi(
			"a",
			`/push/turns/${(payload as { ref: string }).ref}`,
		);
		expect(await opened.json()).toEqual({ agentId: target });
	});

	test("a failure on B is a failed push; a replayed record does not push again", async () => {
		a.sent.length = 0;
		const target = addressOn(a, "builder");
		const builder = b.service.registry
			.live()
			.find((x) => x.name === "builder")!;
		// The turn ends with an API error in the agent's own log on B.
		logs.set("builder", FAILED_LOG);
		b.service.registry.setStatus(builder, "busy");
		b.service.registry.setStatus(builder, "idle");
		await until(() => a.sent.length >= 1, 5000);
		const payload = JSON.parse(
			decrypt(Buffer.from(a.sent[0]!.body), phone.priv, phone.auth).toString(),
		) as PushPayload;
		// B read the error from its log; A says it in plain words.
		expect(payload).toMatchObject({
			kind: "failed",
			title: "builder on b stopped with an error",
			body: "The model service is rate limiting requests. · api",
		});
		expect(
			a.service.push.turnAgent(
				{ kind: "human", login: OWNER, node: "phone" },
				(payload as { ref: string }).ref,
			),
		).toEqual({ agentId: target });
		expect(a.sent[0]!.headers.Topic).toBe((payload as { ref: string }).ref);
		// B's feed publishes again (any change): the same turn stays one push.
		b.service.registry.setStatus(builder, "busy");
		await new Promise((r) => setTimeout(r, 200));
		b.service.registry.setStatus(builder, "gone");
		await new Promise((r) => setTimeout(r, 400));
		expect(a.sent).toHaveLength(1);
	});
});
