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

describe("colorEnabled", () => {
	test("respects NO_COLOR, FORCE_COLOR, TERM=dumb, and TTY", () => {
		expect(colorEnabled({ isTTY: true }, {})).toBe(true);
		expect(colorEnabled({ isTTY: false }, {})).toBe(false);
		expect(colorEnabled({}, {})).toBe(false);

		expect(colorEnabled({ isTTY: true }, { NO_COLOR: "1" })).toBe(false);
		expect(colorEnabled({ isTTY: true }, { NO_COLOR: "" })).toBe(true);
		expect(
			colorEnabled({ isTTY: true }, { NO_COLOR: "1", FORCE_COLOR: "1" }),
		).toBe(false);

		expect(colorEnabled({ isTTY: false }, { FORCE_COLOR: "1" })).toBe(true);
		expect(colorEnabled({ isTTY: true }, { FORCE_COLOR: "0" })).toBe(false);
		expect(colorEnabled({ isTTY: true }, { FORCE_COLOR: "false" })).toBe(false);
		expect(colorEnabled({ isTTY: false }, { FORCE_COLOR: "" })).toBe(false);

		expect(colorEnabled({ isTTY: true }, { TERM: "dumb" })).toBe(false);
	});
});

describe("createStyle and plainStyle", () => {
	test("plainStyle emits no ANSI escapes and styled output strips identically", () => {
		const styled = createStyle(true);
		expect(plainStyle.enabled).toBe(false);
		expect(styled.enabled).toBe(true);

		expect(plainStyle.brand("Pulsar")).toBe("Pulsar");
		expect(plainStyle.sym.ok).toBe("✓");
		expect(plainStyle.harness("antigravity")).toBe("[antigravity]");
		expect(plainStyle.inlineCode("run `pulsar ls`")).toBe("run `pulsar ls`");

		const samples = [
			styled.brand("Pulsar"),
			styled.harness("claude"),
			styled.harness("codex"),
			styled.harness("antigravity"),
			styled.harness("unknown"),
			styled.status("busy"),
			styled.status("idle"),
			styled.status("queued"),
			styled.status("refused"),
			styled.status("other"),
			styled.inlineCode("run `pulsar setup --yes` now"),
		];
		for (const sample of samples) {
			expect(sample).toContain("\u001b[");
		}
		expect(stripAnsi(styled.inlineCode("run `pulsar setup`"))).toBe(
			"run `pulsar setup`",
		);
		expect(stripAnsi(styled.harness("antigravity"))).toBe("[antigravity]");
		expect(stripAnsi(styled.status("busy"))).toBe("busy");
	});

	test("columns aligns ANSI-colored cells by visible width", () => {
		const styled = createStyle(true);
		const rows = styled.columns([
			[styled.bold("claude"), styled.ok("/usr/bin/claude")],
			[styled.bold("antigravity"), styled.warn("Install agy")],
		]);
		expect(rows).toHaveLength(2);
		const plain = rows.map(stripAnsi);
		expect(plain[0]).toBe("claude       /usr/bin/claude");
		expect(plain[1]).toBe("antigravity  Install agy");
	});
});

describe("formatters with style", () => {
	test("checkLine adds color when enabled and preserves exact stripped text", () => {
		const styled = createStyle(true);
		const checks = [
			{ level: "ok" as const, text: "daemon `2.3.0` running", fix: null },
			{
				level: "bad" as const,
				text: "no certificate",
				fix: "run `pulsar mesh on`",
			},
			{ level: "note" as const, text: "mesh is off", fix: "run `pulsar qr`" },
		];
		for (const c of checks) {
			const plain = checkLine(c, plainStyle);
			const colored = checkLine(c, styled);
			expect(plain).not.toContain("\u001b[");
			expect(colored).toContain("\u001b[");
			expect(stripAnsi(colored)).toBe(plain);
		}
	});

	test("format.ts outputs strip back identically to plain text", () => {
		const styled = createStyle(true);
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
			activity: "reviewing code",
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
			question: "who is working on setup",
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

		const pairs = [
			[agentsText([], "project=none"), agentsText([], "project=none", styled)],
			[agentsText([agent], "*"), agentsText([agent], "*", styled)],
			[messageText(msg), formatMessage(msg, styled)],
			[receiptsText([receipt]), receiptsText([receipt], styled)],
			[askText(ask), askText(ask, styled)],
			[
				waitText({ event: "timeout" }, 30),
				waitText({ event: "timeout" }, 30, styled),
			],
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
		] as const;

		for (const [plain, colored] of pairs) {
			expect(plain).not.toContain("\u001b[");
			expect(colored).toContain("\u001b[");
			expect(stripAnsi(colored)).toBe(plain);
		}
	});
});

const cli = join(import.meta.dir, "..", "src", "cli.ts");

function runCli(args: string[], overrides: Record<string, string | undefined>) {
	const env: Record<string, string | undefined> = { ...process.env };
	delete env.FORCE_COLOR;
	delete env.NO_COLOR;
	for (const [key, value] of Object.entries(overrides)) {
		if (value === undefined) delete env[key];
		else env[key] = value;
	}
	const child = spawn("node", [cli, ...args], {
		env,
		stdio: ["ignore", "pipe", "pipe"],
	});
	let out = "";
	let err = "";
	child.stdout.on("data", (c) => (out += c));
	child.stderr.on("data", (c) => (err += c));
	return new Promise<{ code: number | null; out: string; err: string }>(
		(resolve) => child.on("close", (code) => resolve({ code, out, err })),
	);
}

describe("CLI color output (end to end)", () => {
	test("real CLI subprocess toggles ANSI escapes via FORCE_COLOR and NO_COLOR", async () => {
		const helpPlain = await runCli(["--help"], {});
		expect(helpPlain.code).toBe(0);
		expect(helpPlain.err).toBe("");
		expect(helpPlain.out).not.toContain("\u001b[");

		const helpForced = await runCli(["--help"], { FORCE_COLOR: "1" });
		expect(helpForced.code).toBe(0);
		expect(helpForced.err).toBe("");
		expect(helpForced.out).toContain("\u001b[");
		expect(stripAnsi(helpForced.out)).toBe(helpPlain.out);

		const helpDisabled = await runCli(["--help"], {
			FORCE_COLOR: "1",
			NO_COLOR: "1",
		});
		expect(helpDisabled.code).toBe(0);
		expect(helpDisabled.out).toBe(helpPlain.out);

		const acpPlain = await runCli(["acp", "--list"], {});
		expect(acpPlain.code).toBe(0);
		expect(acpPlain.err).toBe("");
		expect(acpPlain.out).not.toContain("\u001b[");

		const acpForced = await runCli(["acp", "--list"], { FORCE_COLOR: "1" });
		expect(acpForced.code).toBe(0);
		expect(acpForced.err).toBe("");
		expect(acpForced.out).toContain("\u001b[");
		expect(
			stripAnsi(acpForced.out)
				.trimEnd()
				.split("\n")
				.map((line) => line.split(/\s{2,}/)),
		).toEqual(
			acpPlain.out
				.trimEnd()
				.split("\n")
				.map((line) => line.split("\t")),
		);

		const acpDisabled = await runCli(["acp", "--list"], {
			FORCE_COLOR: "1",
			NO_COLOR: "1",
		});
		expect(acpDisabled.code).toBe(0);
		expect(acpDisabled.out).toBe(acpPlain.out);
	}, 15_000);
});
