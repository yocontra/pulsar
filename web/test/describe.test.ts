import { expect, test } from "bun:test";
import { describe, sentence } from "../src/builder/describe.ts";
import { parse } from "../src/lib/selector.ts";

const label = (key: string, v: string) =>
	key === "harness" ? ({ claude: "Claude Code", codex: "Codex" }[v] ?? v) : v;
const say = (s: string) => sentence(parse(s).query, label);

test("broadcast audience description covers *, OR, AND, free text, and duplicate keys", () => {
	expect(say("*")).toBe("everyone");
	expect(say("project=apparish")).toBe("all agents in apparish");
	expect(say("machine=studio|desk harness=claude project=apparish")).toBe(
		"Claude Code agents in apparish on studio or desk",
	);
	expect(say("harness=claude|codex|pi")).toBe(
		"Claude Code, Codex or pi agents",
	);
	expect(say("status=busy|idle")).toBe("all agents that are working or idle");
	expect(say("~auth tag=release")).toBe(
		"all agents with tag=release matching “auth”",
	);
	const { tokens } = describe(parse("machine=a machine=b").query, label);
	expect(tokens.map((t) => t.value)).toEqual(["a", "machine=b"]);
	expect(tokens[1]!.code).toBe(true);
});
