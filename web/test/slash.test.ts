import { describe, expect, test } from "bun:test";
import type { CommandEntry } from "../src/api/types.ts";
import {
	commandLine,
	isDrastic,
	needsTerminal,
	partitionCommands,
	rankCommands,
	requiresArgs,
	runsInOneTap,
	slashToken,
} from "../src/lib/slash.ts";

const c = (name: string, extra: Partial<CommandEntry> = {}): CommandEntry => ({
	name,
	description: "",
	source: "builtin",
	...extra,
});

describe("slash commands", () => {
	test("parsing, token detection, ranking, and one-tap gating", () => {
		expect(commandLine(" /compact keep notes ")).toBe("/compact keep notes");
		expect(commandLine("/gh:review 12")).toBe("/gh:review 12");
		for (const bad of [
			"/etc/hosts is a file",
			"/compact\nmore",
			"compact",
			"/",
		])
			expect(commandLine(bad)).toBeNull();

		expect(slashToken("/comp", 5)).toEqual({ q: "comp", end: 5 });
		expect(slashToken("/comp args", 9)).toBeNull();
		expect(slashToken("hi /comp", 8)).toBeNull();

		const list = [
			c("compact"),
			c("context"),
			c("gh:review", { source: "plugin", skill: true }),
			c("review"),
			c("config", { dialog: true }),
			c("color", { dialog: true, args: "<color>" }),
		];
		expect(rankCommands(list, "rev").map((x) => x.name)).toEqual([
			"review",
			"gh:review",
		]);
		expect(rankCommands(list, "cmp").map((x) => x.name)).toEqual(["compact"]);
		expect(
			rankCommands(list, "co")
				.map((x) => x.name)
				.at(-1),
		).toBe("config");
		expect(rankCommands(list, "", ["review"])[0]!.name).toBe("review");

		expect(runsInOneTap(c("recap"))).toBe(true);
		expect(
			needsTerminal(c("compact", { args: "[focus]", terminalOnly: true })),
		).toBe(true);
		expect(runsInOneTap(c("compact", { terminalOnly: true }))).toBe(false);
		for (const n of ["exit", "clear", "restart", "background", "logout"])
			expect(runsInOneTap(c(n))).toBe(false);
		expect(runsInOneTap(c("rename", { args: "<name>" }))).toBe(false);
		expect(runsInOneTap(c("config", { dialog: true }))).toBe(false);
		expect(runsInOneTap(c("tidy", { skill: true }))).toBe(false);

		expect(isDrastic(c("clear"))).toBe(true);
		expect(isDrastic(c("archive"))).toBe(true);
		expect(isDrastic(c("delete"))).toBe(true);
		expect(isDrastic(c("compact"))).toBe(false);

		expect(requiresArgs(c("rename", { args: "<name>" }))).toBe(true);
		expect(requiresArgs(c("compact", { args: "[focus]" }))).toBe(false);
		expect(requiresArgs(c("color", { dialog: true, args: "<color>" }))).toBe(
			true,
		);
		expect(
			requiresArgs(
				c("model", { argumentChoices: [{ value: "a", label: "A" }] }),
			),
		).toBe(true);

		const parts = partitionCommands(
			[
				c("recap"),
				c("compact"),
				c("review", { skill: true }),
				c("vim", { terminalOnly: true }),
			],
			["compact", "vim"],
		);
		expect(parts.recent.map((x) => x.name)).toEqual(["compact"]);
		expect(parts.commands.map((x) => x.name)).toEqual(["recap"]);
		expect(parts.skills.map((x) => x.name)).toEqual(["review"]);
		expect(parts.terminalOnly.map((x) => x.name)).toEqual(["vim"]);
	});
});
