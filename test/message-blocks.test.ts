import { describe, expect, test } from "bun:test";
import {
	BUILTIN_MESSAGE_SCHEMAS,
	parseMessageBlocks,
	validateJsonSchema,
	validateMessageBlocks,
} from "../src/blocks.ts";

const formatBlock = (id: string, data: unknown, fence = "```") =>
	`${fence}json#${id}\n${JSON.stringify(data)}\n${fence}`;

describe("Structured validated message blocks", () => {
	test("extracts top-level CommonMark fences and ignores nested or blockquoted fences", () => {
		const nested = [
			"````markdown",
			"```json#git-commit@1",
			'{"sha":"1111111"}',
			"```",
			"````",
		].join("\n");
		const quoted = [
			"> ```json#git-commit@1",
			'> {"sha":"2222222"}',
			"> ```",
		].join("\n");
		const top = formatBlock("git-commit@1", {
			sha: "cd611dcc",
			branch: "main",
			message: "Wave 0",
		});
		const text = [nested, quoted, "Some prose", top].join("\n\n");

		const parsed = parseMessageBlocks(text);
		expect(parsed).toHaveLength(1);
		expect(parsed[0]?.id).toBe("git-commit@1");
		expect(parsed[0]?.data).toEqual({
			sha: "cd611dcc",
			branch: "main",
			message: "Wave 0",
		});

		const validated = validateMessageBlocks(text);
		expect(validated.errors).toHaveLength(0);
		expect(validated.blocks).toEqual([
			{
				schema: "git-commit",
				version: 1,
				data: { sha: "cd611dcc", branch: "main", message: "Wave 0" },
			},
		]);
	});

	test("supports tilde fences and ignores indented fences and unclosed fences", () => {
		const text = [
			"    ```json#git-commit@1",
			'    {"sha":"aaaaaaa"}',
			"    ```",
			"~~~json#pr-ref@1",
			'{"number":42,"url":"https://github.com/org/repo/pull/42","state":"open"}',
			"~~~",
			"```json#git-commit@1",
			'{"sha":"bbbbbbb"}',
		].join("\n");
		const parsed = parseMessageBlocks(text);
		expect(parsed).toHaveLength(1);
		expect(parsed[0]?.id).toBe("pr-ref@1");
		const validated = validateMessageBlocks(text);
		expect(validated.errors).toHaveLength(0);
		expect(validated.blocks).toHaveLength(1);
	});

	test("validates all 4 built-in schemas and rejects invalid payloads", () => {
		const validText = [
			formatBlock("git-commit@1", {
				sha: "abcdef12",
				files: ["src/blocks.ts"],
			}),
			formatBlock("test-report@1", {
				status: "pass",
				passed: 12,
				failed: 0,
				durationMs: 250,
				failures: [],
			}),
			formatBlock("review-verdict@1", {
				verdict: "approve",
				score: 9.5,
				findings: [{ severity: "low", path: "a.ts", line: 10, message: "nit" }],
			}),
			formatBlock("pr-ref@1", {
				number: 7,
				url: "https://example.com/pr/7",
				state: "merged",
			}),
		].join("\n\n");

		const ok = validateMessageBlocks(validText);
		expect(ok.errors).toHaveLength(0);
		expect(ok.blocks).toHaveLength(4);

		const badText = [
			formatBlock("git-commit@1", { sha: "abc", extra: true }),
			formatBlock("test-report@1", { status: "green", passed: -1 }),
			formatBlock("review-verdict@1", { verdict: "approve", score: 15 }),
			formatBlock("pr-ref@1", { number: 0 }),
		].join("\n\n");

		const bad = validateMessageBlocks(badText);
		expect(bad.blocks).toHaveLength(0);
		expect(bad.errors.length).toBeGreaterThanOrEqual(5);
		expect(bad.errors.some((e) => e.message.includes("minLength"))).toBe(true);
		expect(
			bad.errors.some((e) => e.message.includes("Unexpected property")),
		).toBe(true);
		expect(bad.errors.some((e) => e.message.includes("minimum"))).toBe(true);
		expect(bad.errors.some((e) => e.message.includes("maximum"))).toBe(true);
		expect(
			bad.errors.some((e) =>
				e.message.includes('Missing required property "url"'),
			),
		).toBe(true);
		expect(Object.keys(BUILTIN_MESSAGE_SCHEMAS).sort()).toEqual([
			"git-commit@1",
			"pr-ref@1",
			"review-verdict@1",
			"test-report@1",
		]);
	});

	test("supports custom schema lookup and const/enum/maxLength validation", () => {
		const schema = {
			type: "object" as const,
			required: ["kind", "tag"],
			additionalProperties: false,
			properties: {
				kind: { const: "deploy" },
				tag: { type: "string" as const, maxLength: 10 },
			},
		};
		expect(validateJsonSchema({ kind: "deploy", tag: "v1.0" }, schema)).toEqual(
			[],
		);
		const text = formatBlock("deploy-note@2", {
			kind: "deploy",
			tag: "v1.0.0-alpha.99",
		});
		const unknown = validateMessageBlocks(text);
		expect(unknown.errors[0]?.message).toContain("Unknown block schema");
		const custom = validateMessageBlocks(text, (id) =>
			id === "deploy-note@2" ? schema : undefined,
		);
		expect(custom.errors[0]?.message).toContain("maxLength");
	});

	test("a longer fence keeps backticks in the JSON", () => {
		const parsed = validateMessageBlocks(
			formatBlock(
				"git-commit@1",
				{ sha: "12345678", message: "fix ```nested``` block" },
				"````",
			),
		);
		expect(parsed.errors).toHaveLength(0);
		expect(parsed.blocks[0]?.data.message).toBe("fix ```nested``` block");
	});
});
