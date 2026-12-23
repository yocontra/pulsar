import { describe, expect, test } from "bun:test";
import { mkdir, rm, symlink, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import type { SessionUpdate } from "@agentclientprotocol/sdk";
import { answerControl } from "../src/extension-controls.ts";
import { ACP_PROVIDERS } from "../src/harness-catalog/acp-catalog.ts";
import { AcpCommandCatalog } from "../src/harnesses/acp-commands.ts";
import { AcpSessionControls } from "../src/harnesses/acp-controls.ts";
import {
	antigravityPermissionArguments,
	antigravitySecurityWarning,
	permissionChoices,
} from "../src/harnesses/acp-permission.ts";
import { AcpPlans } from "../src/harnesses/acp-plan.ts";
import {
	antigravityElicitationQuestions,
	antigravityQuestion,
} from "../src/harnesses/acp-questions.ts";
import { normalizeAcpToolMedia } from "../src/harnesses/acp-tool-media.ts";
import { vibeSteeringCommand } from "../src/harnesses/acp-vibe-steering.ts";
import { VibeAcpUsage } from "../src/harnesses/acp-vibe-usage.ts";
import { antigravityCommands } from "../src/harnesses/antigravity-commands.ts";
import type { CommandEntry } from "../src/http/wire.ts";
import { Catalogs } from "../src/service/catalog.ts";
import {
	buildItems,
	mergeHistory,
	mergeLive,
} from "../web/src/session/items.ts";
import { SAMPLE_PDF } from "./fixtures/sample-pdf.ts";
import { withTempDir } from "./helpers.ts";
import { agentRecord } from "./subagent-fixtures.ts";

describe("ACP vibe steering & catalog", () => {
	test("Vibe keeps custom wrappers and explicit arguments on stock ACP", () =>
		withTempDir("pulsar-vibe-script-", async (dir) => {
			const python = join(dir, "python3.14"),
				script = join(dir, "vibe-acp");
			await symlink(process.execPath, python);
			const stock = `#!${python}\n# -*- coding: utf-8 -*-\nimport sys\nfrom vibe.acp.entrypoint import main\nif __name__ == "__main__":\n    if sys.argv[0].endswith("-script.pyw"):\n        sys.argv[0] = sys.argv[0][:-11]\n    elif sys.argv[0].endswith(".exe"):\n        sys.argv[0] = sys.argv[0][:-4]\n    sys.exit(main())\n`;
			await writeFile(script, stock, { mode: 0o700 });
			const command = await vibeSteeringCommand("vibe-acp", [], dir, dir);
			expect([command?.[0], command?.[1].at(-1)]).toEqual([python, script]);
			expect(
				await vibeSteeringCommand("vibe-acp", ["--setup"], dir, dir),
			).toBeUndefined();
			await writeFile(
				script,
				stock.replace("import sys", "import sys\ninitialize_custom_profile()"),
			);
			expect(
				await vibeSteeringCommand("vibe-acp", [], dir, dir),
			).toBeUndefined();
		}));

	test("catalog IDs, binaries & published guide", async () => {
		expect(new Set(ACP_PROVIDERS.map((p) => p.id)).size).toBe(
			ACP_PROVIDERS.length,
		);
		for (const p of ACP_PROVIDERS) {
			expect(p.binary).toMatch(/^[a-z][a-z0-9-]*$/);
			expect(p.source).toStartWith("https://");
		}
		const script = fileURLToPath(
			new URL("../scripts/acp-guide.ts", import.meta.url),
		);
		expect(await Bun.spawn([process.execPath, script, "--check"]).exited).toBe(
			0,
		);
	});
});

describe("ACP plans, tool media & commands", () => {
	test("named & legacy plans update, clear & stay separate", () => {
		const plans = new AcpPlans();
		const first = {
			...plans.apply("root", {
				sessionUpdate: "plan_update",
				plan: {
					type: "items",
					planId: "work",
					entries: [
						{ content: "Review", status: "in_progress", priority: "high" },
					],
				},
			})!,
			ts: 1,
		};
		expect(first.checklist).toEqual([
			{ text: "Review", status: "active", priority: "high" },
		]);
		const md = {
			...plans.apply("root", {
				sessionUpdate: "plan_update",
				plan: {
					type: "markdown",
					planId: "work",
					content: "# Next",
					path: "/private/file",
				},
			})!,
			ts: 2,
		};
		expect([md.id, md.text]).toEqual([first.id, "# Next"]);
		const remove = { sessionUpdate: "plan_removed", planId: "work" } as const;
		const cleared = { ...plans.apply("root", remove)!, ts: 3 };
		expect(plans.apply("root", remove)).toBeNull();
		expect(
			buildItems(
				mergeHistory(mergeLive([first], [md, cleared]).events, [first]),
			),
		).toEqual([]);
		const legacy = {
			sessionUpdate: "plan" as const,
			entries: [
				{
					content: "Save",
					priority: "medium" as const,
					status: "completed" as const,
				},
			],
		};
		const row = plans.apply("root", legacy)!;
		expect([
			plans.apply("root", legacy),
			new AcpPlans().apply("root", legacy)?.id,
		]).toEqual([null, row.id]);
	});

	test("normalizes Python MCP PDF/PNG records & rejects lookalikes/mismatches", () => {
		const blob = Buffer.from(SAMPLE_PDF).toString("base64"),
			uri = "file:///fixture-mcp.pdf",
			url = `data:application/pdf;base64,${blob}`,
			resource = `type='resource' resource=BlobResourceContents(uri=AnyUrl('${uri}'), mimeType='application/pdf', meta=None, blob='${blob}') annotations=None meta=None`,
			link = `name='fixture data PDF' title=None uri=AnyUrl('${url}') description=None mimeType='application/pdf' size=None icons=None annotations=None meta=None type='resource_link'`,
			toolResult = (
				...texts: string[]
			): Extract<SessionUpdate, { sessionUpdate: "tool_call_update" }> => ({
				sessionUpdate: "tool_call_update",
				toolCallId: "fixture",
				status: "completed",
				content: texts.map((text) => ({
					type: "content",
					content: { type: "text", text },
				})),
			});
		expect(
			normalizeAcpToolMedia(toolResult("Summary", resource, link)),
		).toMatchObject({
			content: [
				{ content: { type: "text", text: "Summary" } },
				{
					content: {
						type: "resource",
						resource: { uri, mimeType: "application/pdf" },
					},
				},
				{
					content: {
						type: "resource",
						resource: {
							uri: "file:///fixture%20data%20PDF",
							mimeType: "application/pdf",
						},
					},
				},
			],
		});
		const wrong = toolResult(
			`Returned: ${resource}`,
			resource.replace("mimeType='application/pdf'", "mimeType='image/png'"),
			link.replace(url, "https://example.test/doc.pdf"),
		);
		expect(normalizeAcpToolMedia(wrong)).toBe(wrong);
	});

	test("skills catalog authority, Dirac roots & >500 Antigravity revalidation", () =>
		withTempDir("pulsar-acp-skills-", async (home) => {
			const cwd = join(home, "workspace"),
				adv = (name: string, description = "Skill"): CommandEntry => ({
					name,
					description,
					source: "agent",
				}),
				writeSkill = async (
					dir: string,
					name: string,
					description = "Skill",
				) => {
					await mkdir(dir, { recursive: true });
					await writeFile(
						join(dir, "SKILL.md"),
						`---\nname: ${name}\ndescription: ${description}\n---\n`,
					);
				};
			for (const [root, prefix, name] of [
				[cwd, ".kilo", "review-branch"],
				[cwd, ".diracrules", "review"],
				[home, ".agents", "shared"],
			] as const)
				await writeSkill(join(root, prefix, "skills", name), name);

			const dirac = new AcpCommandCatalog({ harness: "dirac", cwd, home });
			await dirac.refresh();
			expect(
				[
					...dirac
						.list(["review", "shared", "review-branch"].map((n) => adv(n)))
						.values(),
				]
					.filter((c) => c.entry.skill)
					.map((c) => c.entry.name),
			).toEqual(["review", "shared"]);

			const skills = join(home, ".gemini/skills");
			for (let i = 0; i < 505; i++) {
				const n = `custom-${String(i).padStart(3, "0")}`;
				await writeSkill(join(skills, n), n, "Test");
			}
			expect((await antigravityCommands(home, home)).length).toBe(505);
			const agy = new AcpCommandCatalog({
				harness: "antigravity",
				cwd: home,
				home,
			});
			await agy.refresh();
			const list = [adv("custom-504", "Test")];
			expect(agy.list(list).get("custom-504")?.revalidateSkill).toBe(true);
			await rm(join(skills, "custom-504"), { recursive: true });
			await agy.refresh(true);
			expect(agy.list(list).has("custom-504")).toBe(false);
		}));
});

describe("ACP Vibe usage & session controls", () => {
	test("Vibe usage baselines, invalidation, cancellation & steered reconciliation", () => {
		const cum = (i: number, o: number, c: number, lt: number) => ({
				update: {
					promptTokens: i,
					completionTokens: o,
					cachedTokens: c,
					totalTokens: i + o,
					lastTurnTotalTokens: lt,
				},
				usage: {
					inputTokens: i,
					outputTokens: o,
					cachedReadTokens: c,
					totalTokens: i + o,
				},
			}),
			fresh = cum(0, 0, 0, 0),
			first = cum(23, 4, 5, 27),
			second = cum(58, 12, 12, 43),
			resumed = cum(102, 23, 21, 55),
			finish = (
				tally: VibeAcpUsage,
				v: typeof first,
				id = "input",
				stats?: unknown,
			) => {
				tally.userMessage(id);
				tally.observe(v.update);
				return tally.finish(v.usage, "end_turn", stats);
			};
		const running = new VibeAcpUsage();
		running.observe(fresh.update);
		running.begin();
		const tally = new VibeAcpUsage();
		tally.begin();
		expect([finish(running, first), finish(tally, first)]).toEqual([
			{
				inputTokens: 18,
				outputTokens: 4,
				cachedReadTokens: 5,
				totalTokens: 27,
			},
			null,
		]);
		tally.begin();
		expect(finish(tally, second)?.totalTokens).toBe(43);
		tally.invalidate();
		tally.observe(second.update);
		tally.begin();
		expect(finish(tally, resumed)?.totalTokens).toBe(55);

		const steer = new VibeAcpUsage();
		steer.observe(fresh.update);
		steer.begin();
		steer.expectSteer("first");
		steer.userMessage("initial");
		steer.userMessage("first");
		expect(
			finish(steer, second, "initial", [
				[23, 4, 5, 23, 4, 5],
				[58, 12, 12, 35, 8, 7],
			]),
		).toEqual({
			inputTokens: 46,
			cachedReadTokens: 12,
			outputTokens: 12,
			totalTokens: 70,
		});
	});

	test("collaboration-only providers expose modes and withdraw stale permissions", () => {
		const controls = new AcpSessionControls();
		controls.install({
			configOptions: [
				{
					id: "collaboration",
					name: "Collaboration",
					type: "select",
					category: "collaboration_mode",
					currentValue: "plan",
					options: [{ value: "plan", name: "Plan" }],
				},
				{
					id: "permission_mode",
					name: "Permission",
					type: "select",
					currentValue: "yolo",
					options: [{ value: "yolo", name: "YOLO" }],
				},
			],
		});
		expect(controls.selection?.current).toBe("plan");
		expect(controls.permissionPolicy).toBe("yolo");
		controls.update({
			sessionUpdate: "config_option_update",
			configOptions: [],
		});
		expect(controls.selection).toBeNull();
		expect(controls.permissionPolicy).toBeNull();
	});

	test("model config supersedes legacy choices and respects withdrawal", () => {
		const controls = new AcpSessionControls();
		controls.install({
			models: {
				currentModelId: "old",
				availableModels: [
					null,
					{ modelId: "old" },
					{ modelId: "old" },
					{ modelId: " invalid" },
					{ modelId: "bad\nvalue" },
				],
			},
			configOptions: [],
		});
		expect(controls.commandChoices("model")).toEqual([
			{ value: "old", label: "old" },
		]);
		const model = {
			id: "model",
			name: "Model",
			type: "select" as const,
			currentValue: "new",
			options: [{ value: "new", name: "New" }],
		};
		controls.update({
			sessionUpdate: "config_option_update",
			configOptions: [model],
		});
		expect(controls.model).toBe("new");
		expect(controls.hasChoice("model", "old")).toBe(false);
		controls.update({
			sessionUpdate: "config_option_update",
			configOptions: [
				model,
				{
					...model,
					id: "provider",
					category: "model",
					currentValue: "preferred",
					options: [{ value: "preferred", name: "Preferred" }],
				},
			],
		});
		expect(controls.catalog()[0]?.currentArgument).toBe("preferred");
		controls.update({
			sessionUpdate: "config_option_update",
			configOptions: [],
		});
		expect(controls.model).toBeNull();
		expect(controls.catalog()).toEqual([]);
	});

	test("large model/mode/command catalogs, withdrawal & thinking alias hiding", async () => {
		const controls = new AcpSessionControls(),
			mkOpts = (prefix: string, n: number) =>
				Array.from({ length: n }, (_, i) => ({
					value: `${prefix}-${i}`,
					name: `${prefix} ${i}`,
				}));
		controls.install({
			configOptions: [
				{
					id: "model",
					category: "model",
					name: "Model",
					type: "select",
					currentValue: "model-4999",
					options: mkOpts("model", 5000),
				},
			],
		});
		expect([
			controls.hasChoice("model", "model-4998"),
			controls.commandChoices("model").some((c) => c.value === "model-4999"),
		]).toEqual([true, true]);
		controls.update({
			sessionUpdate: "config_option_update",
			configOptions: [],
		});
		expect([controls.model, controls.commandChoices("model")]).toEqual([
			null,
			[],
		]);

		const cmds = Array.from({ length: 6000 }, (_, i) => ({
			name: `skill:fixture-${i}`,
			description: i < 1000 ? "Short" : "🎵".repeat(145),
			source: "skill",
		}));
		const res = await answerControl(
			{ kind: "commands" },
			{ pi: { getCommands: () => cmds }, ctx: undefined, harness: "omp" },
		);
		expect(Buffer.byteLength(JSON.stringify(res.commands))).toBeLessThanOrEqual(
			512 * 1024 + 1,
		);
		const cat = await new Catalogs({
			version: async () => null,
			extension: async () => res,
			opencode: async () => ({ ok: true, body: [] }),
		}).list(agentRecord({ harness: "omp", cwd: null }));
		expect(
			cat.commands.find((i) => i.name === "skill:fixture-999"),
		).toMatchObject({ skill: true, terminalOnly: true });

		const alias = new AcpSessionControls(),
			availableModes = [
				{ id: "off", name: "Thinking: off" },
				{ id: "high", name: "Thinking: high" },
			];
		alias.install({
			modes: { currentModeId: "off", availableModes },
			configOptions: [
				{
					id: "thinking",
					name: "Thinking",
					type: "select",
					category: "thought_level",
					currentValue: "off",
					options: availableModes.map(({ id, name }) => ({ value: id, name })),
				},
			],
		});
		expect(alias.modeChoices()).toEqual([]);
	});

	test("Antigravity ACP security warnings, untruncated commands & ask_question forms", () => {
		const longMsg = "W".repeat(600);
		expect(
			antigravitySecurityWarning({
				optionId: "allow_always",
				name: "Always allow",
				kind: "allow_always",
				_meta: { "agy.security.warning": { message: longMsg } },
			} as never),
		).toBe(`${"W".repeat(509)}...`);

		const choices = permissionChoices(
			[
				{
					optionId: "allow_always",
					name: "Always allow echo",
					kind: "allow_always",
					_meta: {
						"agy.security.warning": {
							title: "Shell grant",
							message: "Allows future echo commands in this session",
						},
					},
				} as never,
				{
					optionId: "reject_once",
					name: "Deny",
					kind: "reject_once",
				},
			],
			false,
		);
		expect(choices?.prompt.options[0]?.description).toBe(
			"Allows future echo commands in this session",
		);

		expect(
			antigravityPermissionArguments(
				{
					toolCallId: "t1",
					rawInput: { CommandLine: "bun test --filter" },
				},
				{ CommandLine: "bun test --filter acp-units" },
			),
		).toEqual({ CommandLine: "bun test --filter acp-units" });

		const q = antigravityQuestion({
			sessionId: "s1",
			toolCall: { toolCallId: "interaction_1", title: "Pick one" },
			options: [
				{ optionId: "a", name: "Continue", kind: "allow_once" },
				{ optionId: "b", name: "Continue", kind: "allow_always" },
			],
		});
		expect(q?.prompt.questions[0]?.options.map((o) => o.label)).toEqual([
			"Continue (1)",
			"Continue (2)",
		]);
		expect(q?.answer({ choice: ["Continue (2)"] })).toBe("b");

		const form = antigravityElicitationQuestions({
			sessionId: "s1",
			mode: "form",
			message: "3 questions",
			requestedSchema: {
				type: "object",
				required: ["q1", "q2"],
				properties: {
					q1: {
						type: "string",
						title: "First question?",
						oneOf: [
							{ const: "1", title: "Same" },
							{ const: "2", title: "Same" },
						],
					},
					q1_other: { type: "string", title: "Other" },
					q10: {
						type: "array",
						title: "Tenth question?",
						items: {
							anyOf: [
								{ const: "1", title: "Alpha" },
								{ const: "2", title: "Beta" },
							],
						},
					},
					q10_other: { type: "string", title: "Other" },
					q2: {
						type: "string",
						title: "Second question?",
						oneOf: [{ const: "1", title: "Yes" }],
					},
					q2_other: { type: "string", title: "Other" },
				},
			},
		});
		expect(form?.prompt.questions.map((item) => item.id)).toEqual([
			"q1",
			"q2",
			"q10",
		]);
		expect(form?.prompt.questions[0]).toMatchObject({
			header: "Question 1",
			question: "First question?",
			allowOther: true,
			options: [{ label: "Same (1)" }, { label: "Same (2)" }],
		});
		expect(
			form?.answer({
				q1: ["Same (2)"],
				q2: ["Custom answer"],
				q10: ["Beta", "Extra note"],
			}),
		).toEqual({
			q1: "2",
			q2_other: "Custom answer",
			q10: ["2"],
			q10_other: "Extra note",
		});
		expect(form?.answer({ q1: ["Same (1)"] })).toBeUndefined();
	});
});
