import { describe, expect, test } from "bun:test";
import { spawn } from "node:child_process";
import { join } from "node:path";
import { checkLine } from "../src/diagnostics/checks.ts";
import {
	agentsText,
	askText,
	formatMessage,
	messageText,
	receiptsText,
	terminalReplyText,
	waitText,
} from "../src/format.ts";
import type { AskResponse } from "../src/http/wire.ts";
import {
	colorEnabled,
	createStyle,
	plainStyle,
	stripAnsi,
} from "../src/style.ts";
import type { DeliveredMessage, PublicAgent, Receipt } from "../src/types.ts";

describe("colorEnabled, style & formatters", () => {
	test("colorEnabled respects NO_COLOR, FORCE_COLOR, TERM=dumb & TTY", () => {
		for (const [tty, env, want] of [
			[{ isTTY: true }, {}, true],
			[{ isTTY: false }, {}, false],
			[{ isTTY: true }, { NO_COLOR: "1", FORCE_COLOR: "1" }, false],
			[{ isTTY: false }, { FORCE_COLOR: "1" }, true],
			[{ isTTY: true }, { FORCE_COLOR: "0" }, false],
			[{ isTTY: true }, { TERM: "dumb" }, false],
		] as Array<
			[Parameters<typeof colorEnabled>[0], Record<string, string>, boolean]
		>)
			expect(colorEnabled(tty, env)).toBe(want);
	});

	test("plainStyle, createStyle, columns, checkLine & format.ts strip identically", () => {
		const styled = createStyle(true);
		expect([
			plainStyle.enabled,
			styled.enabled,
			plainStyle.brand("Pulsar"),
			plainStyle.sym.ok,
			plainStyle.harness("antigravity"),
			plainStyle.inlineCode("run `pulsar ls`"),
		]).toEqual([
			false,
			true,
			"Pulsar",
			"✓",
			"[antigravity]",
			"run `pulsar ls`",
		]);
		for (const s of [
			styled.brand("Pulsar"),
			styled.harness("claude"),
			styled.status("busy"),
			styled.inlineCode("run `pulsar setup --yes`"),
		])
			expect(s).toContain("\u001b[");
		expect([
			stripAnsi(styled.harness("antigravity")),
			stripAnsi(styled.status("busy")),
		]).toEqual(["[antigravity]", "busy"]);
		expect(
			styled
				.columns([
					[styled.bold("claude"), styled.ok("/usr/bin/claude")],
					[styled.bold("antigravity"), styled.warn("Install agy")],
				])
				.map(stripAnsi),
		).toEqual(["claude       /usr/bin/claude", "antigravity  Install agy"]);

		for (const c of [
			{ level: "ok" as const, text: "daemon `2.3.0` running", fix: null },
			{
				level: "bad" as const,
				text: "no certificate",
				fix: "run `pulsar mesh on`",
			},
		]) {
			const plain = checkLine(c, plainStyle),
				colored = checkLine(c, styled);
			expect([
				plain.includes("\u001b["),
				colored.includes("\u001b["),
				stripAnsi(colored),
			]).toEqual([false, true, plain]);
		}

		const agent: PublicAgent = {
			id: "claude:abc",
			name: "claude@pulsar",
			harness: "claude",
			sessionId: "abc",
			pid: 123,
			cwd: "/repo",
			project: "pulsar",
			branch: "main",
			machine: "studio",
			tags: ["role:reviewer"],
			status: "busy",
			model: "claude-opus",
			activity: "reviewing",
			inbound: "accept",
			registered: true,
			reach: "push",
			lastSeen: 1000,
			createdAt: 1000,
		};
		const receipt: Receipt = {
			messageId: "m_1",
			agentId: "claude:abc",
			agentName: "claude@pulsar",
			state: "delivered",
			via: "push",
			attempt: 2,
			detail: "queued",
			updatedAt: 2000,
		};
		const msg: DeliveredMessage = {
			id: "m_1",
			threadId: "t_1",
			fromId: "codex:1",
			fromName: "codex@pulsar",
			to: "claude@pulsar",
			body: "hello\nworld",
			priority: "urgent",
			expectReply: true,
			replyTo: null,
			createdAt: Date.now() - 5000,
			attempt: 2,
			maxAttempts: 5,
			from: {
				id: "codex:1",
				name: "codex@pulsar",
				harness: "codex",
				project: "pulsar",
			},
		};
		const ask: AskResponse = {
			question: "who setup",
			intent: {
				paths: [],
				numbers: [],
				branches: [],
				projects: [],
				machines: [],
				agents: [],
				state: null,
				words: ["setup"],
			},
			matches: [
				{
					agent: {
						...agent,
						machineId: "m1",
						address: "m1/claude:abc",
						state: "busy",
						stateSince: 1000,
						needsYou: null,
						wake: "wakes",
						hasTranscript: true,
						canStop: true,
					},
					score: 10,
					evidence: ["Edited src/setup/index.ts 1m ago"],
				},
			],
			total: 2,
			scanned: 3,
		};
		for (const [plain, colored] of [
			[agentsText([agent], "*"), agentsText([agent], "*", styled)],
			[messageText(msg), formatMessage(msg, styled)],
			[receiptsText([receipt]), receiptsText([receipt], styled)],
			[askText(ask), askText(ask, styled)],
			[
				waitText({ event: "idle", agent }, 30),
				waitText({ event: "idle", agent }, 30, styled),
			],
			[
				waitText({ event: "message", message: msg }, 30),
				waitText({ event: "message", message: msg }, 30, styled),
			],
			[
				terminalReplyText("m_1", { event: "done", receipt }, [receipt])!,
				terminalReplyText(
					"m_1",
					{ event: "done", receipt },
					[receipt],
					styled,
				)!,
			],
		] as const)
			expect([
				plain.includes("\u001b["),
				colored.includes("\u001b["),
				stripAnsi(colored),
			]).toEqual([false, true, plain]);
	});
});

const cli = join(import.meta.dir, "..", "src", "cli.ts");
function runCli(args: string[], overrides: Record<string, string | undefined>) {
	const env: Record<string, string | undefined> = { ...process.env };
	delete env.FORCE_COLOR;
	delete env.NO_COLOR;
	Object.assign(env, overrides);
	const child = spawn("node", [cli, ...args], {
		env,
		stdio: ["ignore", "pipe", "pipe"],
	});
	let out = "",
		err = "";
	child.stdout.on("data", (c) => {
		out += c;
	});
	child.stderr.on("data", (c) => {
		err += c;
	});
	return new Promise<{ code: number | null; out: string; err: string }>(
		(resolve) => child.on("close", (code) => resolve({ code, out, err })),
	);
}

describe("CLI color output (end to end)", () => {
	test("real CLI subprocess toggles ANSI escapes via FORCE_COLOR and NO_COLOR", async () => {
		for (const args of [["--help"], ["acp", "--list"]]) {
			const plain = await runCli(args, {}),
				forced = await runCli(args, { FORCE_COLOR: "1" }),
				disabled = await runCli(args, { FORCE_COLOR: "1", NO_COLOR: "1" });
			expect([
				plain.code,
				forced.code,
				disabled.code,
				plain.out.includes("\u001b["),
				forced.out.includes("\u001b["),
				disabled.out,
			]).toEqual([0, 0, 0, false, true, plain.out]);
			if (args[0] === "--help") expect(stripAnsi(forced.out)).toBe(plain.out);
			else
				expect(
					stripAnsi(forced.out)
						.trimEnd()
						.split("\n")
						.map((l) => l.split(/\s{2,}/)),
				).toEqual(
					plain.out
						.trimEnd()
						.split("\n")
						.map((l) => l.split("\t")),
				);
		}
	}, 15_000);
});
