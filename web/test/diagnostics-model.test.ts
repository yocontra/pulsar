import { describe, expect, test } from "bun:test";
import type { DiagCheck } from "../src/api/types.ts";
import {
	attention,
	fixParts,
	hasProblem,
	type MachineRow,
	passed,
	plainCheck,
	spans,
	upgradeText,
} from "../src/features/diagnostics/model.ts";

const c = (level: DiagCheck["level"], text: string): DiagCheck => ({
	group: "mesh",
	level,
	text,
	fix: null,
});

describe("diagnostics model", () => {
	test("attention, passed, and fixParts command extraction", () => {
		const checks = [
			c("ok", "a"),
			c("note", "b"),
			c("bad", "c"),
			c("note", "d"),
			c("bad", "e"),
			c("ok", "f"),
		];
		expect(attention(checks).map((x) => x.text)).toEqual(["c", "e", "b", "d"]);
		expect(passed(checks).map((x) => x.text)).toEqual(["a", "f"]);
		expect(checks.map((x) => x.text).join("")).toBe("abcdef");

		expect(fixParts("run `pulsar mesh on` again")).toEqual([
			{ code: false, command: false, text: "run " },
			{ code: true, command: true, text: "pulsar mesh on" },
			{ code: false, command: false, text: " again" },
		]);
		const cmds = (f: string) =>
			fixParts(f)
				.filter((p) => p.command)
				.map((p) => p.text);
		expect(cmds("re-run `pulsar setup`")).toEqual(["pulsar setup"]);
		expect(cmds("run `npx pulsar@latest setup`")).toEqual([
			"npx pulsar@latest setup",
		]);
		expect(cmds("let it in with `pulsar mesh allow mbp-a`")).toEqual([
			"pulsar mesh allow mbp-a",
		]);
		expect(cmds("e.g. `headscale nodes register`")).toEqual([
			"headscale nodes register",
		]);
		expect(
			cmds("Start it, e.g. `tmux new -d -s pulsar 'pulsar daemon --service'`"),
		).toEqual(["tmux new -d -s pulsar 'pulsar daemon --service'"]);
		for (const f of [
			"configures no agents (only the `pulsar`)",
			"pass `--client none`",
			"each report is a `client load error` line",
		])
			expect(fixParts(f).some((p) => p.command)).toBe(false);
		expect(fixParts("restart the machine")).toEqual([
			{ code: false, command: false, text: "restart the machine" },
		]);
	});

	test("check lines read as sentences and paths are code", () => {
		expect(plainCheck("pi: found")).toBe("Pi: found.");
		expect(plainCheck("background service not installed")).toBe(
			"Background service not installed.",
		);
		expect(plainCheck("HTTPS certificates are off.")).toBe(
			"HTTPS certificates are off.",
		);
		// A machine name or a path is not a word to capitalize.
		expect(plainCheck("mbp-a did not answer")).toBe("mbp-a did not answer.");
		expect(plainCheck("~/x/y is missing")).toBe("~/x/y is missing.");

		expect(
			spans(
				"background service not loaded (~/Library/LaunchAgents/dev.pulsar.daemon.plist)",
			),
		).toEqual([
			{ code: false, text: "background service not loaded (" },
			{ code: true, text: "~/Library/LaunchAgents/dev.pulsar.daemon.plist" },
			{ code: false, text: ")" },
		]);
		expect(spans("node binary /usr/local/bin/node is missing")).toEqual([
			{ code: false, text: "node binary " },
			{ code: true, text: "/usr/local/bin/node" },
			{ code: false, text: " is missing" },
		]);
		// The full stop of the sentence is not part of the path.
		expect(spans(plainCheck("config at ~/a/b.json"))).toEqual([
			{ code: false, text: "Config at " },
			{ code: true, text: "~/a/b.json" },
			{ code: false, text: "." },
		]);
		for (const plain of ["see https://x.dev/a/b now", "1/2 done", "a/b/c"])
			expect(spans(plain)).toEqual([{ code: false, text: plain }]);
	});

	test("upgrade sentence and the problems filter", () => {
		expect(upgradeText({ name: "mbp-a", version: "2.0.3" }, "2.1.0")).toBe(
			"Upgrade Pulsar on mbp-a. It runs 2.0.3; the newest is 2.1.0.",
		);
		expect(upgradeText({ name: "desk", version: null }, "2.1.0")).toBe(
			"Upgrade Pulsar on desk. The newest is 2.1.0.",
		);
		const row = (over: Partial<MachineRow>) =>
			({ checking: false, report: null, ...over }) as MachineRow;
		const report = (...levels: DiagCheck["level"][]) =>
			({ checks: levels.map((l) => c(l, "x")) }) as MachineRow["report"];
		expect(hasProblem(row({ report: report("ok", "bad") }))).toBe(true);
		expect(hasProblem(row({ report: report("ok", "note") }))).toBe(false);
		// No report is a problem; a machine still being checked is not yet.
		expect(hasProblem(row({}))).toBe(true);
		expect(hasProblem(row({ checking: true }))).toBe(false);
	});
});
