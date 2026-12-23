import { describe, expect, test } from "bun:test";
import {
	checkSentence,
	cleanChecks,
	fixSentence,
	redactReport,
} from "../src/diagnostics/checks.ts";
import {
	SENSITIVE_SAYS,
	SensitiveSession,
} from "../src/harnesses/sensitive.ts";
import type { LocalDiagnostics } from "../src/http/wire.ts";
import { RpcError, refuse } from "../src/rpc.ts";
import { machineSilent } from "../src/service/queue.ts";

const caught = async (run: () => unknown) => {
	try {
		await run();
	} catch (e) {
		return e as RpcError;
	}
	throw new Error("did not fail");
};

describe("the daemon writes sentences for the person", () => {
	test("refuse keeps the code and marks the message as said", async () => {
		const e = await caught(() => refuse("conflict", "It already left."));
		expect(e).toBeInstanceOf(RpcError);
		expect([e.code, e.message, e.data]).toEqual([
			"conflict",
			"It already left.",
			{ said: true },
		]);
	});

	test("a diagnostics check says what is wrong and what to do", () => {
		expect(checkSentence("background service not installed")).toBe(
			"Background service not installed.",
		);
		expect(checkSentence("pi: found, not configured")).toBe(
			"Pi: found, not configured.",
		);
		// Not a plain word first: a machine name or a path stays as it is.
		expect(checkSentence("mbp-a did not answer")).toBe("mbp-a did not answer.");
		expect(checkSentence("~/x is missing.")).toBe("~/x is missing.");
		expect(checkSentence("z".repeat(500))).toHaveLength(500);
		expect(fixSentence("pulsar setup --desktop")).toBe(
			"Run `pulsar setup --desktop`.",
		);
		expect(fixSentence("run `pulsar setup --client pi`")).toBe(
			"Run `pulsar setup --client pi`.",
		);
		expect(fixSentence("update or remove the old one")).toBe(
			"Update or remove the old one.",
		);
		const once = cleanChecks(
			[
				{
					group: "mesh",
					level: "bad",
					text: "node cert missing",
					fix: "pulsar setup",
				},
				{ group: "mesh", level: "ok", text: "MagicDNS on" },
			],
			true,
		);
		expect(once).toEqual([
			{
				group: "mesh",
				level: "bad",
				text: "Node cert missing.",
				fix: "Run `pulsar setup`.",
			},
			{ group: "mesh", level: "ok", text: "MagicDNS on.", fix: null },
		]);
		// A report that passes a second machine does not change again.
		expect(cleanChecks(once, true)).toEqual(once);
	});

	test("a local report is redacted first, then made a sentence", () => {
		const secret = "aB3dE5gH7jK9mN1pQ3sT5vW7yZ9bC1dF3hJ5kL7nP9rS";
		const report = redactReport(
			{
				checks: cleanChecks([
					{
						group: "x",
						level: "bad",
						text: `leak ${secret}`,
						fix: `use ${secret}`,
					},
				]),
				facts: { tailscale: null, certDays: null, harnesses: [] },
			} as unknown as LocalDiagnostics,
			"/Users/a",
		);
		expect(report.checks[0]).toMatchObject({
			text: "Leak [redacted].",
			fix: "Use [redacted].",
		});
	});

	test("a silent machine gives a sentence and a code, no raw error", () => {
		expect(machineSilent("studio")).toEqual({
			partial:
				"Messages that wait on studio could not be loaded. The machine did not answer.",
			partialCode: "machine_silent",
		});
	});

	test("Sensitive errors are sentences with the old codes", async () => {
		for (const text of Object.values(SENSITIVE_SAYS))
			expect(text).toMatch(/^[A-Z].*\.$/);
		const s = new SensitiveSession("no-such-harness", "/");
		const open = await caught(() => s.open());
		expect([open.code, open.message, open.data]).toEqual([
			"unsupported",
			SENSITIVE_SAYS.harness,
			{ said: true },
		]);
		const prompt = await caught(() => s.prompt("hello"));
		expect([prompt.code, prompt.message]).toEqual([
			"conflict",
			SENSITIVE_SAYS.closed,
		]);
	});
});

test("a refusal frame for another machine keeps the sentence flag", async () => {
	const { fail, isSaid } = await import("../src/federation/actions.ts");
	const { RpcError } = await import("../src/rpc.ts");
	const said = new RpcError(
		"queue_closed",
		"The agent takes no messages now.",
		{
			said: true,
		},
	);
	expect(isSaid(said)).toBe(true);
	expect(isSaid(new RpcError("internal", "boom"))).toBe(false);
	expect(fail(said.code, said.message, isSaid(said))).toEqual({
		ok: false,
		code: "queue_closed",
		message: "The agent takes no messages now.",
		said: true,
	});
	expect(fail("internal", "boom")).toEqual({
		ok: false,
		code: "internal",
		message: "boom",
	});
});
