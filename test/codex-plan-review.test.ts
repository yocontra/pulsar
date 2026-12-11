import { describe, expect, test } from "bun:test";
import { spawn } from "node:child_process";
import { writeFileSync } from "node:fs";
import { delimiter, join } from "node:path";
import { fileURLToPath } from "node:url";
import { codexAcpPlan } from "../src/harnesses/acp-permission.ts";
import {
	CodexPlanReview,
	codexPlanIn,
	codexPlanPicker,
} from "../src/harnesses/codex-plan-review.ts";
import type { ServerReply } from "../src/harnesses/types.ts";
import type { Agent } from "../src/types.ts";
import { operator, startDaemon, until } from "./helpers.ts";
import { SoftAuthenticator } from "./webauthn.ts";

const plan = {
	turnId: "turn-42",
	itemId: "item-23",
	text: "# Test plan\n\n- Write a local test fixture.\n- Confirm expected output.",
};
const event = (type: string, payload: Record<string, unknown> = {}) =>
	JSON.stringify({ type: "event_msg", payload: { type, ...payload } });
const started = event("task_started", {
	turn_id: plan.turnId,
	collaboration_mode_kind: "plan",
});
const item = event("item_completed", {
	turn_id: plan.turnId,
	item: { type: "Plan", id: plan.itemId, text: plan.text },
});
const completed = event("task_complete", { turn_id: plan.turnId });
const popup = `  Implement this plan?\n\n\n› 1. Yes, implement this plan          Switch to Default and start coding\n  2. Yes, clear context and implement  Fresh thread with this plan\n  3. No, stay in Plan mode             Continue planning with the model\n\n  enter select · esc back\n`;
const screen = `• Proposed Plan\n\n  Test plan\n\n  - Write a local test fixture.\n  - Confirm expected output.\n\n${popup}`;
const agent = { sessionId: "thread-1" } as Agent;
const answer = (choice: string): ServerReply => ({
	decision: "answer",
	answer: { kind: "plan", choice },
	note: null,
});

describe("Codex native plan review", () => {
	test("extracts only latest completed Plan and maps active pickers", () => {
		expect(codexPlanIn([started, item, completed].join("\n"))).toEqual(plan);
		for (const bad of [
			[started, item],
			[started, item, completed, started],
			[started, item, event("user_message"), completed],
			[started, item, event("turn_aborted"), completed],
			[started, event("plan_update", { plan: plan.text }), completed],
			[
				started,
				item,
				completed,
				event("thread_settings_applied", {
					thread_settings: { collaboration_mode: { mode: "default" } },
				}),
			],
		])
			expect(codexPlanIn(bad.join("\n"))).toBeNull();

		expect(
			[...codexPlanPicker(screen)!.entries()].map(([{ id }, key]) => [id, key]),
		).toEqual([
			["approve", "1"],
			["clear-context", "2"],
			["revise", "3"],
		]);
		expect(codexPlanPicker(`${screen}\n› Normal composer\n`)).toBeNull();
		expect(
			codexPlanPicker(
				popup
					.replace(
						"  2. Yes, clear context and implement  Fresh thread with this plan",
						"     Yes, clear context and implement  No approved plan available",
					)
					.replace("  3.", "  2."),
			)?.size,
		).toBe(2);
	});

	test.each([
		["approve", "1"],
		["clear-context", "2"],
		["revise", "3"],
	] as const)("checks the screen and delivers %s once", async (choice, key) => {
		let visible = screen;
		const sent: string[] = [];
		const review = new CodexPlanReview(
			async () => plan,
			async () => ({
				id: "terminal-1",
				read: async () => visible,
				key: async (k, expectedScreen) => {
					expect(expectedScreen).toBe(visible);
					sent.push(k);
					visible = "› Normal composer";
					return true;
				},
			}),
		);
		const prompt = await review.pending(agent, plan);
		expect(prompt?.prompt).toMatchObject({ kind: "plan", plan: plan.text });
		expect([
			await review.reply(prompt!, answer(choice)),
			await review.reply(prompt!, answer(choice)),
			await review.pending(agent, plan),
		]).toEqual([true, false, null]);
		expect(sent).toEqual([key]);
	});

	test("refuses changed plan, replaced terminal & unrelated transcript", async () => {
		let [current, visible, id] = [plan, screen, "terminal-1"];
		const review = new CodexPlanReview(
			async () => current,
			async () => ({
				id,
				read: async () => visible,
				key: async () => {
					throw new Error("must not send");
				},
			}),
		);
		const prompt = (await review.pending(agent, plan))!;
		current = { ...plan, text: "Different plan text." };
		expect(await review.reply(prompt, answer("approve"))).toBe(false);
		current = plan;
		id = "terminal-2";
		expect(await review.reply(prompt, answer("approve"))).toBe(false);
		id = "terminal-1";
		visible = `Completely unrelated plan text.\n${popup}`;
		expect([
			await review.pending(agent, plan),
			await review.reply(prompt, answer("approve")),
		]).toEqual([null, false]);
	});
});

test("codex-acp plan choices & E2E passkey-signed ACP plan review", async () => {
	const req = {
		sessionId: "session",
		toolCall: {
			kind: "switch_mode",
			toolCallId: "plan-review:item-23",
			rawInput: { plan: plan.text },
		},
		options: [
			{
				kind: "allow_once",
				optionId: "implement_plan",
				name: "Implement plan",
			},
			{ kind: "reject_once", optionId: "revise_plan", name: "Revise plan" },
		],
	} as const;
	expect(codexAcpPlan({ ...req, options: [...req.options] })).toEqual({
		kind: "plan",
		plan: plan.text,
		planFile: null,
		choices: [
			{ id: "implement_plan", label: "Implement plan", approves: true },
			{ id: "revise_plan", label: "Revise plan", approves: false },
		],
	});
	expect(codexAcpPlan({ ...req, options: [req.options[0]] })).toBeNull();

	const { daemon, home, cleanup } = await startDaemon({
		approvals: { answerable: () => true },
	});
	const op = await operator();
	const provider = join(home, "codex-acp");
	writeFileSync(
		provider,
		`#!/bin/sh\nexec "${process.execPath}" "${fileURLToPath(new URL("./fixtures/acp-agent.ts", import.meta.url))}" "$@"\n`,
		{ mode: 0o700 },
	);
	const bridge = spawn(
		process.execPath,
		[fileURLToPath(new URL("../src/cli.ts", import.meta.url)), "acp", "codex"],
		{
			cwd: home,
			env: {
				...process.env,
				HOME: home,
				PATH: `${home}${delimiter}${process.env.PATH}`,
			},
			stdio: ["pipe", "pipe", "pipe"],
		},
	);
	let output = "";
	for (const s of [bridge.stdout, bridge.stderr])
		s.on("data", (c) => {
			output += String(c);
		});
	const exit = new Promise((r) => bridge.once("close", r));
	try {
		const agentId = "codex:fixture%2Facp";
		await until(() => daemon.service.registry.get(agentId)?.status === "idle");
		const [origin, rp] = [
			"http://localhost:4100",
			{ rpId: "localhost", origins: ["http://localhost:4100"] },
		];
		const user = {
			kind: "human",
			login: "test@example.com",
			node: "fixture",
			verified: true,
		} as const;
		const key = new SoftAuthenticator({ origin, rpId: rp.rpId });
		const ap = daemon.service.approvals;
		await ap.passkeys.verifyRegistration(
			user.login,
			rp,
			key.register(
				await ap.passkeys.registrationOptions(user.login, rp, {
					label: "Fixture",
				}),
			),
		);
		for (const choice of ["implement_plan", "revise_plan"]) {
			await op.call("send", {
				to: `agent:${agentId}`,
				body: "fixture-plan-review",
			});
			await until(() => ap.pendingFor(agentId)[0]?.kind === "plan");
			const prompt = ap.pendingFor(agentId)[0]!;
			expect(prompt.prompt).toMatchObject({
				kind: "plan",
				plan: "# Fixture plan\n\nWrite a local test.",
			});
			const reply = { kind: "plan", choice } as const;
			const optRes = (await ap.options(user, rp, prompt.requestId, "answer", {
				answer: reply,
			})) as { options: { challenge: string } };
			const dec = await ap.decide(user, rp, prompt.requestId, {
				decision: "answer",
				answer: reply,
				assertion: key.assert(optRes.options),
			});
			expect(dec.approval.state).toBe(
				choice === "implement_plan" ? "allowed" : "denied",
			);
			await until(() => output.includes(`Permission ${choice}`));
		}
	} finally {
		bridge.kill();
		await exit;
		op.close();
		await daemon.stop();
		cleanup();
	}
}, 20_000);
