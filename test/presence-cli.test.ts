import { afterAll, describe, expect, test } from "bun:test";
import { spawn } from "node:child_process";
import type { PulsarService } from "../src/service/index.ts";
import {
	agentClient,
	until as baseUntil,
	builtCli,
	registration,
	startDaemon,
} from "./helpers.ts";
import { FakePresence } from "./presence-fake.ts";
import { SoftAuthenticator } from "./webauthn.ts";

const ORIGIN = "http://localhost:4100";
const rp = { rpId: "localhost", origins: [ORIGIN] };
const user = {
	kind: "human" as const,
	login: "me@example.com",
	node: "phone",
	verified: true,
};
const stops: (() => Promise<void>)[] = [];
afterAll(async () => {
	for (const s of stops.splice(0)) await s();
});

async function daemon(native: FakePresence | null) {
	const d = await startDaemon({
		machine: "studio",
		approvals: { answerable: () => true, probe: () => null },
		presence: { native },
	});
	stops.push(async () => {
		await d.daemon.stop();
		d.cleanup();
	});
	return d;
}

function cli(home: string, args: string[], session = "agent-shell") {
	const child = spawn(process.execPath, [builtCli(), ...args], {
		env: {
			...process.env,
			PULSAR_HOME: home,
			PULSAR_HARNESS: "pi",
			PULSAR_SESSION_ID: session,
			PULSAR_NO_SCAN: "1",
		},
		stdio: ["ignore", "pipe", "pipe"],
	});
	let [out, err] = ["", ""];
	child.stdout.on("data", (d) => {
		out += d;
	});
	child.stderr.on("data", (d) => {
		err += d;
	});
	return {
		done: new Promise<{ code: number | null; out: string; err: string }>((r) =>
			child.on("close", (code) => r({ code, out, err })),
		),
		stderr: () => err,
	};
}

async function enroll(service: PulsarService, label: string) {
	const auth = new SoftAuthenticator({ origin: ORIGIN, rpId: "localhost" });
	await service.approvals.passkeys.verifyRegistration(
		user.login,
		rp,
		auth.register(
			await service.approvals.passkeys.registrationOptions(user.login, rp, {
				label,
			}),
		),
	);
	return auth;
}

const until = (check: () => boolean, ms = 15_000) => baseUntil(check, ms, 20);

describe("sensitive CLI commands from agent shell", () => {
	test("mesh owner requires presence and names the agent", async () => {
		const native = new FakePresence("denied", "granted");
		const { daemon: d, home } = await daemon(native);
		const no = await cli(home, ["mesh", "owner", "me@example.com"]).done;
		expect([no.code, d.service.poolMembers.owner]).toEqual([1, null]);
		expect(no.err).toContain("Not confirmed");
		const yes = await cli(home, ["mesh", "owner", "me@example.com"]).done;
		expect([yes.code, d.service.poolMembers.owner]).toEqual([
			0,
			"me@example.com",
		]);
		expect(yes.out).toContain("confirmed with Touch ID");
		expect(native.shown[1]).toMatch(/asked by agent \S+ \(pi\) on studio/);
	}, 30_000);

	test("passkeys remove confirms yes/no in the app with passkey", async () => {
		const { daemon: d, home } = await daemon(null);
		const auth = await enroll(d.service, "iPhone");
		await enroll(d.service, "MacBook");
		const pending = () =>
			d.service.app.views.attention().items.filter((i) => i.approval);
		const mac = d.service.approvals.passkeys
			.list()
			.find((k) => k.label === "MacBook")!;
		const yesRun = cli(home, ["passkeys", "remove", mac.id], "agent-shell-2");
		await until(
			() =>
				yesRun.stderr().includes("(the Pulsar app)") && pending().length === 1,
		);
		const card = pending()[0]!.approval!;
		expect(card.prompt).toMatchObject({
			kind: "confirm",
			title: `Confirm: remove passkey 'MacBook' (${mac.id.slice(0, 8)})`,
		});
		const answer = { kind: "confirm" as const, confirmed: true };
		const opts = await d.service.approvals.options(
			user,
			rp,
			card.requestId,
			"answer",
			{ answer },
		);
		await d.service.approvals.decide(user, rp, card.requestId, {
			decision: "answer",
			answer,
			assertion: auth.assert((opts as { options: never }).options),
		});
		expect((await yesRun.done).code).toBe(0);
		expect(d.service.approvals.passkeys.list().map((k) => k.label)).toEqual([
			"iPhone",
		]);
	}, 30_000);

	test("shell send reports terminal unconfirmed receipt", async () => {
		const d = await daemon(null);
		const peer = await agentClient(
			registration({
				sessionId: "receipt-reader",
				project: "receipts",
				name: "receipt-reader",
			}),
		);
		try {
			const run = cli(
				d.home,
				[
					"send",
					`agent:${peer.agent.id}`,
					"check receipts",
					"--await-reply",
					"--timeout",
					"8",
				],
				"waiting-shell-0",
			);
			await until(() => peer.pushes.length > 0, 6000);
			const id = peer.pushes[0]!.message.id;
			const receipt = {
				...d.daemon.store.receipt(id, peer.agent.id)!,
				state: "nacked" as const,
				detail: "Delivery unknown: confirmation lost",
			};
			d.daemon.store.setReceipt(receipt);
			d.daemon.service.deliveries.settle(id, receipt);
			const r = await run.done;
			expect(r.code).toBe(0);
			expect(r.out).toContain(`${id} has unconfirmed delivery:`);
		} finally {
			peer.client.close();
		}
	});
});
