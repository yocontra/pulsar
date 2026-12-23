import { describe, expect, test } from "bun:test";
import { renderToStaticMarkup } from "react-dom/server";
import type { CommandRule } from "../src/api/types.ts";
import { GuardrailsCard } from "../src/settings/GuardrailsCard.tsx";
import {
	resolveSection,
	settingsGroups,
	splitSection,
	subPageTitle,
} from "../src/settings/groups.ts";
import {
	changedRules,
	newRule,
	ruleText,
	ruleWord,
} from "../src/settings/guardrails.ts";

const rule = (id: string, over: Partial<CommandRule> = {}): CommandRule => ({
	id,
	pattern: `cmd ${id}`,
	match: "prefix",
	action: "deny",
	reason: null,
	enabled: true,
	createdAt: 1,
	updatedAt: 1,
	...over,
});

const card = (rules: CommandRule[] | null, failed = false) =>
	renderToStaticMarkup(
		<GuardrailsCard
			rules={rules}
			failed={failed}
			busy={false}
			className=""
			inputClass=""
			onRetry={() => {}}
			onSave={() => {}}
		/>,
	);

describe("command guardrails (BUG-035)", () => {
	const saved = [rule("a"), rule("b")];
	const added = newRule({
		pattern: " git push --force ",
		match: "contains",
		action: "confirm",
		reason: " ",
	});

	test("no change is made from a list that is not loaded", () => {
		expect(changedRules(null, { type: "add", rule: added })).toBeNull();
		expect(changedRules(null, { type: "toggle", id: "a" })).toBeNull();
		expect(changedRules(null, { type: "delete", id: "a" })).toBeNull();
	});

	test("a change keeps the saved rules", () => {
		expect(changedRules(saved, { type: "add", rule: added })).toEqual([
			...saved,
			added,
		]);
		expect(added.pattern).toBe("git push --force");
		expect(added.reason).toBeNull();
		expect(
			changedRules(saved, { type: "toggle", id: "a" })?.map((r) => r.enabled),
		).toEqual([false, true]);
		expect(
			changedRules(saved, { type: "delete", id: "a" })?.map((r) => r.id),
		).toEqual(["b"]);
	});

	test("loading and a failed load are not the empty list", () => {
		const loading = card(null);
		expect(loading).toContain('aria-label="Loading guardrails"');
		expect(loading).not.toContain("No guardrails yet.");
		expect(loading).toMatch(/<fieldset[^>]*\sdisabled=""/);

		const failed = card(null, true);
		expect(failed).toContain("Try again");
		expect(failed).toContain("Couldn&#x27;t load the guardrails.");
		expect(failed).not.toContain("No guardrails yet.");
		expect(failed).toMatch(/<fieldset[^>]*\sdisabled=""/);

		const empty = card([]);
		expect(empty).toContain("No guardrails yet.");
		expect(empty).not.toMatch(/<fieldset[^>]*\sdisabled=""/);
	});

	test("a rule reads in words, and a paused rule says so", () => {
		expect(ruleText(rule("a"))).toBe("Blocks a command that starts with this");
		expect(ruleText(rule("a", { action: "confirm", match: "regex" }))).toBe(
			"Asks for your passkey before a command that matches this pattern",
		);
		const html = card([rule("a"), rule("b", { enabled: false })]);
		expect(html).not.toMatch(/\(prefix\)|· deny/);
		expect(html.match(/Paused/g)?.length).toBe(1);
		expect(html).toContain('aria-label="Delete rule cmd a"');
	});
});

describe("settings sections", () => {
	const ids = [
		"general",
		"appearance",
		"shortcuts",
		"push",
		"keys",
		"sessions",
		"machines",
		"voice",
		"control",
		"integrations",
		"x-diagnostics",
		"x-usage-limits",
		"x-agent-activity",
		"x-automations",
		"x-new-thing",
	];

	test("groups follow user intent", () => {
		const groups = settingsGroups(ids, (id) => id);
		expect(groups.map((g) => g.label)).toEqual([
			"Preferences",
			"Machines",
			"Access",
			"Tools and automation",
		]);
		const of = (label: string) => groups.find((g) => g.label === label)?.items;
		// The three notification sections are neighbors.
		expect(of("Preferences")).toEqual([
			"general",
			"appearance",
			"shortcuts",
			"push",
			"x-agent-activity",
			"x-usage-limits",
			"voice",
		]);
		expect(of("Machines")).toEqual(["machines", "x-diagnostics"]);
		expect(of("Access")).toEqual(["keys", "sessions", "control"]);
		// A section that no group names comes last.
		expect(of("Tools and automation")).toEqual([
			"integrations",
			"x-automations",
			"x-new-thing",
		]);
	});

	test("a phone section can have pages under it", () => {
		expect(splitSection("control:guardrail:new")).toEqual({
			base: "control",
			sub: "guardrail:new",
		});
		expect(splitSection("integrations:linear")).toEqual({
			base: "integrations",
			sub: "linear",
		});
		expect(splitSection("keys")).toEqual({ base: "keys" });
		// Remote desktop keeps its own form.
		expect(splitSection("desktop:studio")).toEqual({ base: "desktop:studio" });
		expect(splitSection(undefined)).toEqual({ base: undefined });
		expect(subPageTitle("integrations", "jira")).toBe("Jira Cloud");
		expect(subPageTitle("control", "profile:new")).toBe("New profile");
		expect(subPageTitle("control", "profile:p_1")).toBe("Profile");
		expect(subPageTitle("control", "guardrail:gr_1")).toBe("Guardrail");
		expect(subPageTitle("control", "nope")).toBeNull();
		expect(subPageTitle("integrations", "nope")).toBeNull();
	});

	test("a rule row has one or two words", () => {
		expect(ruleWord(rule("a"))).toBe("Blocks");
		expect(ruleWord(rule("a", { action: "confirm" }))).toBe("Asks first");
		expect(ruleWord(rule("a", { enabled: false }))).toBe("Paused");
	});

	test("a link names a section with or without the extension prefix", () => {
		expect(resolveSection("keys", ids)).toBe("keys");
		expect(resolveSection("x-usage-limits", ids)).toBe("x-usage-limits");
		expect(resolveSection("usage-limits", ids)).toBe("x-usage-limits");
		expect(resolveSection("nope", ids)).toBeNull();
		expect(resolveSection(undefined, ids)).toBeNull();
	});
});
