import { describe, expect, test } from "bun:test";
import { roleName, splitCard } from "../src/features/launch/card.ts";

describe("sensitive permission card", () => {
	test("splits the tool title from its exact arguments", () => {
		expect(splitCard('Run command {"command":"rm -rf build"}')).toEqual({
			tool: "Run command",
			input: { command: "rm -rf build" },
			raw: "",
		});
	});

	test("keeps a title that has no arguments", () => {
		expect(splitCard("Tool request {}")).toEqual({
			tool: "Tool request",
			input: null,
			raw: "",
		});
		expect(splitCard("Read file")).toEqual({
			tool: "Read file",
			input: null,
			raw: "",
		});
	});

	test("wraps arguments that are not an object", () => {
		expect(splitCard('Edit ["a.ts","b.ts"]').input).toEqual({
			input: ["a.ts", "b.ts"],
		});
	});

	test("shows cut-off arguments as text, never drops them", () => {
		expect(splitCard('Write file {"path":"/tmp/x","content":"abc')).toEqual({
			tool: "Write file",
			input: null,
			raw: '{"path":"/tmp/x","content":"abc',
		});
	});

	test("names roles in plain words", () => {
		expect(roleName("user", "Kiro")).toBe("You");
		expect(roleName("assistant", "Kiro")).toBe("Kiro");
		expect(roleName("tool", "Kiro")).toBe("Tool");
		expect(roleName("system", "Kiro")).toBe("Note");
	});
});
