import { describe, expect, test } from "bun:test";
import type { DiagCheck } from "../src/api/types.ts";
import {
	attention,
	fixParts,
	passed,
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
});
