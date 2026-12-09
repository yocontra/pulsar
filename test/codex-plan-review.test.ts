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

const popup = `  Implement this plan?


› 1. Yes, implement this plan          Switch to Default and start coding
  2. Yes, clear context and implement  Fresh thread with this plan
  3. No, stay in Plan mode             Continue planning with the model

  enter select · esc back
`;
const screen = `• Proposed Plan

  Test plan

  - Write a local test fixture.
  - Confirm expected output.

${popup}`;
const agent = { sessionId: "thread-1" } as Agent;
const answer = (choice: string): ServerReply => ({
	decision: "answer",
	answer: { kind: "plan", choice },
	note: null,
});

describe("Codex native plan review", () => {
	test("requires a completed structured Plan in the latest turn", () => {
		expect(codexPlanIn([started, item, completed].join("\n"))).toEqual(plan);
		expect(codexPlanIn([started, item].join("\n"))).toBeNull();
		expect(
			codexPlanIn([started, item, completed, started].join("\n")),
		).toBeNull();
		expect(
			codexPlanIn([started, item, event("user_message"), completed].join("\n")),
		).toBeNull();
		expect(
			codexPlanIn([started, item, event("turn_aborted"), completed].join("\n")),
		).toBeNull();
		expect(
			codexPlanIn(
				[started, event("plan_update", { plan: plan.text }), completed].join(
					"\n",
				),
			),
		).toBeNull();
		expect(
			codexPlanIn(
				[
					started,
					item,
					completed,
					event("thread_settings_applied", {
						thread_settings: { collaboration_mode: { mode: "default" } },
					}),
				].join("\n"),
			),
		).toBeNull();
	});

	test("maps the upstream native numbered choices and ignores non-active pickers", () => {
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

	for (const [choice, key] of [
		["approve", "1"],
		["clear-context", "2"],
		["revise", "3"],
	] as const) {
		test(`checks the screen and delivers ${choice} once`, async () => {
			let visible = screen;
			const sent: string[] = [];
			const review = new CodexPlanReview(
				async () => plan,
				async () => ({
					id: "terminal-1",
					read: async () => visible,
					key: async (key, expectedScreen) => {
						expect(expectedScreen).toBe(visible);
						sent.push(key);
						visible = "› Normal composer";
						return true;
					},
				}),
			);
			const prompt = await review.pending(agent, plan);
			expect(prompt?.prompt).toMatchObject({ kind: "plan", plan: plan.text });
			expect(await review.reply(prompt!, answer(choice))).toBe(true);
			expect(await review.reply(prompt!, answer(choice))).toBe(false);
			expect(await review.pending(agent, plan)).toBeNull();
			expect(sent).toEqual([key]);
		});
	}

	test("refuses a changed plan, a replaced terminal, and an unrelated transcript", async () => {
		let current = plan;
		let visible = screen;
		let id = "terminal-1";
		const review = new CodexPlanReview(
			async () => current,
			async () => ({
				id,
				read: async () => visible,
				key: async () => {
					throw new Error("must not send an answer");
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
		expect(await review.pending(agent, plan)).toBeNull();
		expect(await review.reply(prompt, answer("approve"))).toBe(false);
	});
});

test("managed codex-acp exposes native plan choices and rejects unrelated switch-mode requests", () => {
	const request = {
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
	expect(codexAcpPlan({ ...request, options: [...request.options] })).toEqual({
		kind: "plan",
		plan: plan.text,
		planFile: null,
		choices: [
			{ id: "implement_plan", label: "Implement plan", approves: true },
			{ id: "revise_plan", label: "Revise plan", approves: false },
		],
	});
	expect(
		codexAcpPlan({ ...request, options: [request.options[0]] }),
	).toBeNull();
});

test("managed Codex reviews a plan and sends the signed choice to the ACP provider", async () => {
	const { daemon, home, cleanup } = await startDaemon({
		approvals: { answerable: () => true },
	});
	const op = await operator();
	const provider = join(home, "codex-acp");
	const fixture = fileURLToPath(
		new URL("./fixtures/acp-agent.ts", import.meta.url),
	);
	const cli = fileURLToPath(new URL("../src/cli.ts", import.meta.url));
	writeFileSync(
		provider,
		`#!/bin/sh\nexec "${process.execPath}" "${fixture}" "$@"\n`,
		{ mode: 0o700 },
	);
	const bridge = spawn(process.execPath, [cli, "acp", "codex"], {
		cwd: home,
		env: {
			...process.env,
			HOME: home,
			PATH: `${home}${delimiter}${process.env.PATH}`,
		},
		stdio: ["pipe", "pipe", "pipe"],
	});
	let output = "";
	for (const stream of [bridge.stdout, bridge.stderr]) {
		stream.on("data", (chunk) => {
			output += String(chunk);
		});
	}
	const exit = new Promise((resolve) => bridge.once("close", resolve));
	try {
		const agentId = "codex:fixture%2Facp";
		await until(() => daemon.service.registry.get(agentId)?.status === "idle");
		const origin = "http://localhost:4100";
		const rp = { rpId: "localhost", origins: [origin] };
		const user = {
			kind: "human",
			login: "test@example.com",
			node: "fixture",
			verified: true,
		} as const;
		const key = new SoftAuthenticator({ origin, rpId: rp.rpId });
		const approvals = daemon.service.approvals;
		const registration = await approvals.passkeys.registrationOptions(
			user.login,
			rp,
			{ label: "Fixture" },
		);
		await approvals.passkeys.verifyRegistration(
			user.login,
			rp,
			key.register(registration),
		);
		for (const choice of ["implement_plan", "revise_plan"]) {
			await op.call("send", {
				to: `agent:${agentId}`,
				body: "fixture-plan-review",
			});
			const pending = () => approvals.pendingFor(agentId)[0];
			await until(() => pending()?.kind === "plan");
			const prompt = pending()!;
			expect(prompt.prompt).toMatchObject({
				kind: "plan",
				plan: "# Fixture plan\n\nWrite a local test.",
			});
			const reply = { kind: "plan", choice } as const;
			const request = (await approvals.options(
				user,
				rp,
				prompt.requestId,
				"answer",
				{ answer: reply },
			)) as { options: { challenge: string } };
			const result = await approvals.decide(user, rp, prompt.requestId, {
				decision: "answer",
				answer: reply,
				assertion: key.assert(request.options),
			});
			expect(result.approval.state).toBe(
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
}, 15_000);
