import { describe, expect, test } from "bun:test";
import { mkdir, rm, symlink, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import type { SessionUpdate } from "@agentclientprotocol/sdk";
import { answerControl } from "../src/extension-controls.ts";
import { ACP_PROVIDERS } from "../src/harnesses/acp-catalog.ts";
import { AcpCommandCatalog } from "../src/harnesses/acp-commands.ts";
import { AcpSessionControls } from "../src/harnesses/acp-controls.ts";
import { AcpPlans } from "../src/harnesses/acp-plan.ts";
import { normalizeAcpToolMedia } from "../src/harnesses/acp-tool-media.ts";
import { vibeSteeringCommand } from "../src/harnesses/acp-vibe-steering.ts";
import { antigravityCommands } from "../src/harnesses/antigravity-commands.ts";
import type { CommandEntry } from "../src/http/wire.ts";
import { Catalogs } from "../src/service/catalog.ts";
import { VibeAcpUsage } from "../src/usage/acp-vibe.ts";
import {
	buildItems,
	mergeHistory,
	mergeLive,
} from "../web/src/session/items.ts";
import { PNG_BASE64 } from "./fixtures/acp-image-samples.ts";
import { SAMPLE_PDF } from "./fixtures/sample-pdf.ts";
import { withTempDir } from "./helpers.ts";
import { agentRecord } from "./subagent-fixtures.ts";

describe("ACP vibe steering & catalog", () => {
	test("Vibe keeps custom wrappers and explicit arguments on stock ACP", () =>
		withTempDir("pulsar-vibe-script-", async (dir) => {
			const python = join(dir, "python3.14");
			const script = join(dir, "vibe-acp");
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

	test("catalog IDs, binaries, published guide & provider mappings", async () => {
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
		expect(
			Object.fromEntries(
				ACP_PROVIDERS.filter((p) => p.distribution === "adapter").map((p) => [
					p.id,
					[p.binary, ...p.args],
				]),
			),
		).toEqual({
			amp: ["amp-acp"],
			claude: ["claude-agent-acp"],
			codex: ["codex-acp"],
			deepagents: ["deepagents-acp"],
			"minimax-code": ["code-acp", "acp"],
			pi: ["pi-acp"],
		});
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
		const markdown = {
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
		expect([markdown.id, markdown.text]).toEqual([first.id, "# Next"]);
		const remove = { sessionUpdate: "plan_removed", planId: "work" } as const;
		const cleared = { ...plans.apply("root", remove)!, ts: 3 };
		expect(plans.apply("root", remove)).toBeNull();
		expect(
			buildItems(
				mergeHistory(mergeLive([first], [markdown, cleared]).events, [first]),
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
		expect(plans.apply("root", legacy)).toBeNull();
		expect(new AcpPlans().apply("root", legacy)?.id).toBe(row.id);
	});

	const blob = Buffer.from(SAMPLE_PDF).toString("base64");
	const uri = "file:///fixture-mcp.pdf";
	const resource = `type='resource' resource=BlobResourceContents(uri=AnyUrl('${uri}'), mimeType='application/pdf', meta=None, blob='${blob}') annotations=None meta=None`;
	const url = `data:application/pdf;base64,${blob}`;
	const link = `name='fixture data PDF' title=None uri=AnyUrl('${url}') description=None mimeType='application/pdf' size=None icons=None annotations=None meta=None type='resource_link'`;
	const toolResult = (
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

	test("normalizes Python MCP PDF/PNG records & rejects lookalikes/mismatches", () => {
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
		const raster = (r: string) =>
			r.replaceAll("application/pdf", "image/png").replace(blob, PNG_BASE64);
		expect(
			normalizeAcpToolMedia(toolResult(raster(resource), raster(link))),
		).toMatchObject({
			content: [
				{ content: { resource: { mimeType: "image/png", blob: PNG_BASE64 } } },
				{ content: { resource: { mimeType: "image/png", blob: PNG_BASE64 } } },
			],
		});
		const wrong = toolResult(
			`Returned: ${resource}`,
			resource.replace("mimeType='application/pdf'", "mimeType='image/png'"),
			raster(link).replace("mimeType='image/png'", "mimeType='image/jpeg'"),
			link.replace(url, "https://example.test/doc.pdf"),
		);
		expect(normalizeAcpToolMedia(wrong)).toBe(wrong);
	});

	const advertised = (name: string, description = "Skill"): CommandEntry => ({
		name,
		description,
		source: "agent",
	});

	test("skills catalog authority, Dirac roots & >500 Antigravity revalidation", () =>
		withTempDir("pulsar-acp-skills-", async (home) => {
			const cwd = join(home, "workspace");
			for (const [root, prefix, name] of [
				[cwd, ".kilo", "review-branch"],
				[cwd, ".diracrules", "review"],
				[home, ".agents", "shared"],
			] as const) {
				const p = join(root, prefix, "skills", name, "SKILL.md");
				await mkdir(dirname(p), { recursive: true });
				await writeFile(p, `---\nname: ${name}\ndescription: Skill\n---\n`);
			}
			const kilo = new AcpCommandCatalog({ harness: "kilo", cwd, home });
			await kilo.refresh();
			const entries = kilo.list([
				advertised("review-branch"),
				advertised("user-command"),
				advertised("user-command:skill"),
			]);
			expect(entries.get("review-branch")?.entry.skill).toBe(true);
			expect(entries.get("user-command")?.entry.skill).toBeUndefined();
			expect(entries.get("user-command:skill")?.entry.skill).toBe(true);

			const dirac = new AcpCommandCatalog({ harness: "dirac", cwd, home });
			await dirac.refresh();
			expect(
				[
					...dirac
						.list(
							["review", "shared", "review-branch"].map((n) => advertised(n)),
						)
						.values(),
				]
					.filter((c) => c.entry.skill)
					.map((c) => c.entry.name),
			).toEqual(["review", "shared"]);

			const skills = join(home, ".gemini/skills");
			for (let i = 0; i < 505; i++) {
				const n = `custom-${String(i).padStart(3, "0")}`;
				await mkdir(join(skills, n), { recursive: true });
				await writeFile(
					join(skills, n, "SKILL.md"),
					`---\nname: ${n}\ndescription: Test\n---\n`,
				);
			}
			expect((await antigravityCommands(home, home)).length).toBe(505);
			const agy = new AcpCommandCatalog({
				harness: "antigravity",
				cwd: home,
				home,
			});
			await agy.refresh();
			const list = [advertised("custom-504", "Test")];
			expect(agy.list(list).get("custom-504")?.revalidateSkill).toBe(true);
			await rm(join(skills, "custom-504"), { recursive: true });
			await agy.refresh(true);
			expect(agy.list(list).has("custom-504")).toBe(false);
		}));
});

describe("ACP Vibe usage & session controls", () => {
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
	});
	const fresh = cum(0, 0, 0, 0);
	const first = cum(23, 4, 5, 27);
	const second = cum(58, 12, 12, 43);
	const resumed = cum(102, 23, 21, 55);
	const finish = (
		tally: VibeAcpUsage,
		v: typeof first,
		id = "input",
		stats?: unknown,
	) => {
		tally.userMessage(id);
		tally.observe(v.update);
		return tally.finish(v.usage, "end_turn", stats);
	};

	test("Vibe usage baselines, invalidation, cancellation & steered reconciliation", () => {
		const running = new VibeAcpUsage();
		running.observe(fresh.update);
		running.begin();
		expect(finish(running, first)).toEqual({
			inputTokens: 18,
			outputTokens: 4,
			cachedReadTokens: 5,
			totalTokens: 27,
		});
		const reopened = new VibeAcpUsage();
		reopened.observe({ ...second.update, lastTurnTotalTokens: 0 });
		reopened.begin();
		expect(finish(reopened, resumed)?.totalTokens).toBe(55);

		const tally = new VibeAcpUsage();
		tally.begin();
		expect(finish(tally, first)).toBeNull();
		tally.begin();
		expect(finish(tally, second)?.totalTokens).toBe(43);
		tally.invalidate();
		tally.observe(second.update);
		tally.begin();
		expect(finish(tally, resumed)?.totalTokens).toBe(55);

		const firstStep = [23, 4, 5, 23, 4, 5];
		const secondStep = [58, 12, 12, 35, 8, 7];
		const steer = new VibeAcpUsage();
		steer.observe(fresh.update);
		steer.begin();
		steer.expectSteer("first");
		steer.userMessage("initial");
		steer.userMessage("first");
		expect(finish(steer, second, "initial", [firstStep, secondStep])).toEqual({
			inputTokens: 46,
			cachedReadTokens: 12,
			outputTokens: 12,
			totalTokens: 70,
		});
		steer.begin();
		steer.userMessage("original");
		steer.expectSteer("exact");
		steer.userMessage("exact");
		expect(finish(steer, second, "original", [firstStep])).toBeNull();
	});

	test("large model/mode/command catalogs, withdrawal & thinking alias hiding", async () => {
		const controls = new AcpSessionControls();
		controls.install({
			configOptions: [
				{
					id: "model",
					category: "model",
					name: "Model",
					type: "select",
					currentValue: "model-4999",
					options: Array.from({ length: 5000 }, (_, i) => ({
						value: `model-${i}`,
						name: `Model ${i}`,
					})),
				},
			],
		});
		expect(controls.hasChoice("model", "model-4998")).toBe(true);
		expect(
			controls.commandChoices("model").some((c) => c.value === "model-4999"),
		).toBe(true);
		controls.update({
			sessionUpdate: "config_option_update",
			configOptions: [],
		});
		expect([controls.model, controls.commandChoices("model")]).toEqual([
			null,
			[],
		]);

		for (const protocol of ["config", "legacy"] as const) {
			const c = new AcpSessionControls();
			const opts = Array.from({ length: 5000 }, (_, i) => ({
				value: `mode-${i}`,
				name: `Mode ${i}`,
			}));
			const cfg = {
				id: "agent-mode",
				category: "mode" as const,
				type: "select" as const,
				name: "Mode",
				currentValue: "mode-4999",
				options: opts,
			};
			c.install(
				protocol === "config"
					? { configOptions: [cfg] }
					: {
							modes: {
								currentModeId: "mode-4999",
								availableModes: opts.map(({ value, name }) => ({
									id: value,
									name,
								})),
							},
						},
			);
			expect(
				Buffer.byteLength(JSON.stringify(c.modeChoices())),
			).toBeLessThanOrEqual(128 * 1024 + 1);
			const agent = {
				request: async () => ({
					configOptions: [{ ...cfg, currentValue: "mode-4998" }],
				}),
			} as unknown as Parameters<typeof c.select>[0];
			expect(await c.select(agent, "t", "mode-4998")).toEqual({
				result: "ok",
				mode: "mode-4998",
			});
		}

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

		const alias = new AcpSessionControls();
		const availableModes = [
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
});
