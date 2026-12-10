import { describe, expect, test } from "bun:test";
import { mkdir, symlink, writeFile } from "node:fs/promises";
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
			const stock = `#!${python}
# -*- coding: utf-8 -*-
import sys
from vibe.acp.entrypoint import main
if __name__ == "__main__":
    if sys.argv[0].endswith("-script.pyw"):
        sys.argv[0] = sys.argv[0][:-11]
    elif sys.argv[0].endswith(".exe"):
        sys.argv[0] = sys.argv[0][:-4]
    sys.exit(main())
`;
			await writeFile(script, stock, { mode: 0o700 });
			const command = await vibeSteeringCommand("vibe-acp", [], dir, dir);
			expect(command?.[0]).toBe(python);
			expect(command?.[1].at(-1)).toBe(script);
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
			await writeFile(script, stock.replaceAll('"', "'"));
			expect((await vibeSteeringCommand("vibe-acp", [], dir, dir))?.[0]).toBe(
				python,
			);
		}));

	test("keeps provider IDs unique and uses local ACP executables", () => {
		expect(new Set(ACP_PROVIDERS.map((p) => p.id)).size).toBe(
			ACP_PROVIDERS.length,
		);
		for (const p of ACP_PROVIDERS) {
			expect(p.binary).toMatch(/^[a-z][a-z0-9-]*$/);
			expect(["npx", "uvx", "bunx", "npm", "sh", "bash"]).not.toContain(
				p.binary,
			);
			expect(p.source).toStartWith("https://");
		}
	});

	test("the published command table matches the catalog", async () => {
		const script = fileURLToPath(
			new URL("../scripts/acp-guide.ts", import.meta.url),
		);
		const check = Bun.spawn([process.execPath, script, "--check"]);
		expect(await check.exited).toBe(0);
	});

	test("uses Antigravity, Deep Agents Code, and separate ACP adapters as cataloged", () => {
		expect(
			ACP_PROVIDERS.filter((p) => p.label.toLowerCase().includes("google")).map(
				({ id, binary, args, distribution }) => [
					id,
					binary,
					...args,
					distribution,
				],
			),
		).toEqual([["antigravity", "agy", "acp", "native"]]);
		expect(
			ACP_PROVIDERS.filter(({ id }) => id.startsWith("deepagents")).map(
				({ id, binary, args }) => [id, binary, ...args],
			),
		).toEqual([
			["deepagents", "deepagents-acp"],
			["deepagents-code", "dcode", "--acp"],
		]);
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

describe("ACP plans & tool media & commands", () => {
	test("a named plan changes format, clears, and stays cleared across history paging", () => {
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
		expect(markdown.id).toBe(first.id);
		expect(markdown.text).toBe("# Next");
		const remove = { sessionUpdate: "plan_removed", planId: "work" } as const;
		const cleared = { ...plans.apply("root", remove)!, ts: 3 };
		expect(plans.apply("root", remove)).toBeNull();
		const live = mergeLive([first], [markdown, cleared]).events;
		expect(buildItems(mergeHistory(live, [first]))).toEqual([]);
		expect(plans.apply("child", remove)?.id).not.toBe(first.id);
	});

	test("repeated legacy plan reports share one row and stay separate from named plans", () => {
		const plans = new AcpPlans();
		const entries = [
			{ content: "Save", priority: "medium", status: "completed" },
		] as const;
		const update = { sessionUpdate: "plan" as const, entries: [...entries] };
		const row = plans.apply("root", update)!;
		expect(plans.apply("root", update)).toBeNull();
		expect(new AcpPlans().apply("root", update)?.id).toBe(row.id);
		expect(
			plans.apply("root", {
				sessionUpdate: "plan_update",
				plan: { type: "items", planId: "default", entries: [...entries] },
			})?.id,
		).not.toBe(row.id);
		expect(
			plans.apply("root", { sessionUpdate: "plan", entries: [] })?.checklist,
		).toEqual([]);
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

	test("restores exact Python MCP PDF resource and data link tool results", () => {
		expect(
			normalizeAcpToolMedia(toolResult("Summary", resource, link)),
		).toEqual({
			...toolResult(),
			content: [
				{ type: "content", content: { type: "text", text: "Summary" } },
				{
					type: "content",
					content: {
						type: "resource",
						resource: { uri, blob, mimeType: "application/pdf" },
					},
				},
				{
					type: "content",
					content: {
						type: "resource",
						resource: {
							uri: "file:///fixture%20data%20PDF",
							blob,
							mimeType: "application/pdf",
						},
					},
				},
			],
		});
	});

	test("preserves prose, code, invalid PDFs, and URI-only tool results", () => {
		const lookalikes = toolResult(
			`Returned record: ${resource}`,
			`\`\`\`python\n${resource}\n\`\`\``,
			`${link}\n`,
			resource.replace("mimeType='application/pdf'", "mimeType='image/png'"),
			resource.replace(blob, Buffer.from("Not a PDF").toString("base64")),
			resource.replace(
				blob,
				Buffer.from("%PDF-1.4\ntruncated").toString("base64"),
			),
			link.replace(url, "https://example.test/document.pdf"),
			url,
		);
		expect(normalizeAcpToolMedia(lookalikes)).toBe(lookalikes);
		const nonTool: SessionUpdate = {
			sessionUpdate: "agent_message_chunk",
			content: { type: "text", text: resource },
		};
		expect(normalizeAcpToolMedia(nonTool)).toBe(nonTool);
	});

	test("restores Crow PNG blob and data-link records with consistent raster declarations", () => {
		const raster = (record: string) =>
			record
				.replaceAll("application/pdf", "image/png")
				.replace(blob, PNG_BASE64);
		expect(
			normalizeAcpToolMedia(toolResult(raster(resource), raster(link))),
		).toMatchObject({
			content: [
				{
					content: {
						type: "resource",
						resource: { mimeType: "image/png", blob: PNG_BASE64 },
					},
				},
				{
					content: {
						type: "resource",
						resource: { mimeType: "image/png", blob: PNG_BASE64 },
					},
				},
			],
		});
		const wrong = toolResult(
			raster(resource).replace("mimeType='image/png'", "mimeType='image/gif'"),
			raster(link).replace("mimeType='image/png'", "mimeType='image/jpeg'"),
			raster(link).replaceAll("image/png", "image/svg+xml"),
			`Shown as text: ${raster(resource)}`,
		);
		expect(normalizeAcpToolMedia(wrong)).toBe(wrong);
	});

	const advertised = (
		name: string,
		description = "A workspace skill",
		args?: string,
	): CommandEntry => ({ name, description, source: "agent", args });

	test("managed skills retain provider authority and qualify verified native syntax", () =>
		withTempDir("pulsar-acp-skills-", async (home) => {
			const cwd = join(home, "workspace");
			for (const name of ["review-branch", "disabled", "user-command"]) {
				const path = join(cwd, ".kilo", "skills", name, "SKILL.md");
				await mkdir(dirname(path), { recursive: true });
				await writeFile(
					path,
					`---\nname: ${name}\ndescription: A workspace skill\n---\nExample.\n`,
				);
			}
			const kilo = new AcpCommandCatalog({ harness: "kilo", cwd, home });
			await kilo.refresh();
			const entries = kilo.list([
				advertised("review-branch"),
				advertised("user-command", "The provider command with the same name"),
				advertised("user-command:skill"),
			]);
			expect(entries.get("review-branch")).toEqual({
				entry: { ...advertised("review-branch"), skill: true },
			});
			expect(entries.get("user-command")?.entry.skill).toBeUndefined();
			expect(entries.get("user-command:skill")?.entry.skill).toBe(true);
			expect(entries.has("disabled")).toBe(false);
			expect(kilo.list([]).size).toBe(0);

			const command = advertised(
				"test",
				"An advertised command",
				"instructions for the skill",
			);
			const vibe = new AcpCommandCatalog({
				harness: "mistral-vibe",
				cwd,
				home,
			});
			expect(vibe.list([command]).get("test")).toEqual({
				entry: { ...command, skill: true },
			});
			const other = new AcpCommandCatalog({ harness: "opencode", cwd, home });
			await other.refresh();
			expect(other.list([command]).get("test")?.entry.skill).toBeUndefined();
			expect(
				other.list([advertised("user-command:skill")]).get("user-command:skill")
					?.entry.skill,
			).toBeUndefined();
		}));

	test("Dirac annotates only provider-advertised skills matching its native roots", () =>
		withTempDir("dirac-skills-", async (home) => {
			const cwd = join(home, "work");
			for (const [root, prefix, name] of [
				[cwd, ".diracrules", "review"],
				[home, ".agents", "shared"],
				[cwd, ".claude", "disabled"],
				[cwd, ".kilo", "wrong"],
			] as const) {
				const path = join(root, prefix, "skills", name, "SKILL.md");
				await mkdir(dirname(path), { recursive: true });
				await writeFile(
					path,
					`---\nname: ${name}\ndescription: A workspace skill\n---\nInspect.\n`,
				);
			}
			const catalog = new AcpCommandCatalog({ harness: "dirac", cwd, home });
			await catalog.refresh();
			const entries = catalog.list(
				["review", "shared", "wrong", "config:skill"].map((n) => advertised(n)),
			);
			expect(
				[...entries.values()]
					.filter((c) => c.entry.skill)
					.map((c) => c.entry.name),
			).toEqual(["review", "shared"]);
			expect(entries.has("disabled")).toBeFalse();
			expect(
				catalog
					.list([advertised("review", "Command with the same name")])
					.get("review")?.entry.skill,
			).toBeUndefined();
		}));

	test("native and managed Antigravity keep installed skills past entry 500 and recheck withdrawn skills", () =>
		withTempDir("pulsar-large-skills-", async (home) => {
			const skills = join(home, ".gemini", "skills");
			for (let i = 0; i < 520; i++) {
				const name = `custom-${String(i).padStart(3, "0")}`;
				const folder = join(skills, name);
				await mkdir(folder, { recursive: true });
				await writeFile(
					join(folder, "SKILL.md"),
					`---\nname: ${name}\ndescription: Test command\n---\nTest`,
				);
			}
			expect((await antigravityCommands(home, home)).length).toBe(520);
			const catalog = new AcpCommandCatalog({
				harness: "antigravity",
				cwd: home,
				home,
			});
			const name = "custom-519";
			const list = [
				{ name, source: "agent" as const, description: "Test command" },
			];
			await catalog.refresh();
			expect(catalog.list(list).get(name)?.revalidateSkill).toBe(true);
			await mkdir(join(skills, name), { recursive: true }).catch(() => {});
			const { rm } = await import("node:fs/promises");
			await rm(join(skills, name), { recursive: true });
			await catalog.refresh(true);
			expect(catalog.list(list).has(name)).toBe(false);
		}));
});

describe("ACP Vibe usage", () => {
	const cumulative = (
		input: number,
		output: number,
		cached: number,
		lastTurn: number,
	) => ({
		update: {
			promptTokens: input,
			completionTokens: output,
			cachedTokens: cached,
			totalTokens: input + output,
			lastTurnTotalTokens: lastTurn,
		},
		usage: {
			inputTokens: input,
			outputTokens: output,
			cachedReadTokens: cached,
			totalTokens: input + output,
		},
	});
	const fresh = cumulative(0, 0, 0, 0);
	const first = cumulative(23, 4, 5, 27);
	const second = cumulative(58, 12, 12, 43);
	const resumed = cumulative(102, 23, 21, 55);
	const finish = (
		tally: VibeAcpUsage,
		value: typeof first,
		id = "input",
		stats?: unknown,
	) => {
		tally.userMessage(id);
		tally.observe(value.update);
		return tally.finish(value.usage, "end_turn", stats);
	};

	test("Vibe accepts fresh and reopened baselines, and separates cached input", () => {
		const running = new VibeAcpUsage();
		running.observe(fresh.update);
		running.begin();
		expect(finish(running, first)).toEqual({
			inputTokens: 18,
			outputTokens: 4,
			cachedReadTokens: 5,
			totalTokens: 27,
		});
		running.begin();
		expect(finish(running, second)).toEqual({
			inputTokens: 28,
			outputTokens: 8,
			cachedReadTokens: 7,
			totalTokens: 43,
		});
		const reopened = new VibeAcpUsage();
		reopened.observe({ ...second.update, lastTurnTotalTokens: 0 });
		reopened.begin();
		expect(finish(reopened, resumed)).toEqual({
			inputTokens: 35,
			outputTokens: 11,
			cachedReadTokens: 9,
			totalTokens: 55,
		});
	});

	test("missing, reset, overlapping, failed, and steered Vibe baselines", () => {
		const tally = new VibeAcpUsage();
		tally.begin();
		expect(finish(tally, first)).toBeNull();
		tally.begin();
		expect(finish(tally, second)?.totalTokens).toBe(43);
		tally.begin();
		expect(finish(tally, first)).toBeNull();
		tally.userMessage("detached");
		tally.begin();
		expect(finish(tally, second)).toBeNull();
		tally.invalidate();
		tally.observe(second.update);
		tally.begin();
		expect(finish(tally, resumed)?.totalTokens).toBe(55);

		const overlap = new VibeAcpUsage();
		overlap.observe(fresh.update);
		overlap.begin();
		overlap.userMessage("our-prompt");
		overlap.userMessage("another-input");
		expect(finish(overlap, first, "our-prompt")).toBeNull();
		overlap.observe(first.update);
		overlap.begin();
		overlap.userMessage("ours");
		overlap.observe({ ...second.update, lastTurnTotalTokens: 40 });
		expect(overlap.finish(second.usage, "end_turn")).toBeNull();
		overlap.begin();
		overlap.userMessage("cancelled");
		overlap.observe(resumed.update);
		expect(overlap.finish(resumed.usage, "cancelled")).toBeNull();
		overlap.begin();
		overlap.userMessage("transport-failure");
		expect(overlap.finish(null)).toBeNull();
		overlap.begin();
		expect(finish(overlap, resumed)).toBeNull();

		const steer = new VibeAcpUsage();
		steer.observe(fresh.update);
		steer.begin();
		steer.expectSteer("missing");
		expect(finish(steer, first)).toBeNull();
		steer.begin();
		steer.expectSteer("refused")();
		expect(finish(steer, second)?.totalTokens).toBe(43);
	});

	const firstStep = [23, 4, 5, 23, 4, 5];
	const secondStep = [58, 12, 12, 35, 8, 7];

	test("Vibe reconciles distinct native model steps into one steered turn", () => {
		const tally = new VibeAcpUsage();
		tally.observe(fresh.update);
		tally.begin();
		tally.expectSteer("first");
		tally.expectSteer("second");
		tally.userMessage("initial");
		tally.userMessage("first");
		tally.userMessage("first");
		tally.userMessage("second");
		expect(
			finish(tally, second, "initial", [firstStep, firstStep, secondStep]),
		).toEqual({
			inputTokens: 46,
			cachedReadTokens: 12,
			outputTokens: 12,
			totalTokens: 70,
		});
		tally.begin();
		expect(finish(tally, resumed)?.totalTokens).toBe(55);
	});

	test.each([
		{ reason: "no samples", stats: undefined },
		{ reason: "missing first response", stats: [secondStep] },
		{ reason: "missing last response", stats: [firstStep] },
		{ reason: "wrong delta", stats: [firstStep, [58, 12, 12, 35, 13, 7]] },
	])("Vibe excludes a steered turn with $reason", ({ stats }) => {
		const tally = new VibeAcpUsage();
		tally.observe(fresh.update);
		tally.begin();
		tally.userMessage("original");
		tally.expectSteer("exact");
		tally.userMessage("exact");
		expect(finish(tally, second, "original", stats)).toBeNull();
	});

	test("an unrelated input invalidates the matched native stats", () => {
		const tally = new VibeAcpUsage();
		tally.observe(fresh.update);
		tally.begin();
		tally.expectSteer("steer");
		tally.userMessage("steer");
		tally.userMessage("detached");
		expect(finish(tally, second, "next", [firstStep, secondStep])).toBeNull();
	});
});

describe("ACP model & mode catalog controls", () => {
	test("large ACP model catalogs keep current model, allow selection, and handle withdrawal & hints", () => {
		const controls = new AcpSessionControls();
		const options = Array.from({ length: 5000 }, (_, i) => ({
			value: `model-${i}`,
			name: `Provider model ${i}`,
		}));
		controls.install({
			configOptions: [
				{
					id: "model",
					category: "model",
					name: "Model",
					type: "select",
					currentValue: "model-4999",
					options,
				},
			],
		});
		const choices = controls.commandChoices("model");
		expect(choices.some(({ value }) => value === "model-179")).toBe(true);
		expect(choices.some(({ value }) => value === "model-4999")).toBe(true);
		expect(choices.some(({ value }) => value === "model-4998")).toBe(false);
		expect(controls.hasChoice("model", "model-4998")).toBe(true);
		expect(controls.hasChoice("model", "unknown")).toBe(false);

		const withdraw = new AcpSessionControls();
		withdraw.install({
			configOptions: [
				{
					id: "model",
					name: "Model",
					category: "model",
					type: "select",
					currentValue: "local",
					options: [{ value: "local", name: "Local" }],
				},
			],
		});
		expect(withdraw.model).toBe("local");
		withdraw.update({
			sessionUpdate: "config_option_update",
			configOptions: [],
		});
		expect(withdraw.model).toBeNull();
		expect(withdraw.commandChoices("model")).toEqual([]);

		withdraw.update({
			sessionUpdate: "available_commands_update",
			availableCommands: [
				{ name: "review", description: "Review a change", input: { hint: "" } },
				{ name: "status", description: "Show status", input: null },
			],
		});
		const [review, status] = withdraw.catalog();
		expect(review?.args).toBe("<input>");
		expect(status?.args).toBeUndefined();
	});

	test.each(["config", "legacy"] as const)(
		"large %s ACP mode catalogs retain active mode and switch beyond the wire limit",
		async (protocol) => {
			const controls = new AcpSessionControls();
			const options = Array.from({ length: 5000 }, (_, i) => ({
				value: `mode-${i}`,
				name: `Provider mode ${i}`,
			}));
			const config = (currentValue: string) => ({
				id: "agent-mode",
				category: "mode" as const,
				type: "select" as const,
				name: "Mode",
				currentValue,
				options,
			});
			controls.install(
				protocol === "config"
					? { configOptions: [config("mode-4999")] }
					: {
							modes: {
								currentModeId: "mode-4999",
								availableModes: options.map(({ value, name }) => ({
									id: value,
									name,
								})),
							},
						},
			);
			const choices = controls.modeChoices();
			expect(Buffer.byteLength(JSON.stringify(choices))).toBeLessThanOrEqual(
				128 * 1024 + 1,
			);
			expect(choices.some(({ id }) => id === "mode-4999")).toBe(true);
			expect(choices.some(({ id }) => id === "mode-4998")).toBe(false);
			const calls: unknown[] = [];
			const agent = {
				request: async (...args: unknown[]) => {
					calls.push(args.slice(0, 2));
					return { configOptions: [config("mode-4998")] };
				},
			} as unknown as Parameters<typeof controls.select>[0];
			expect(await controls.select(agent, "thread", "mode-4998")).toEqual({
				result: "ok",
				mode: "mode-4998",
			});
			expect(calls).toEqual([
				protocol === "config"
					? [
							"session/set_config_option",
							{
								sessionId: "thread",
								configId: "agent-mode",
								value: "mode-4998",
							},
						]
					: ["session/set_mode", { sessionId: "thread", modeId: "mode-4998" }],
			]);
			expect(controls.modeChoices().some(({ id }) => id === "mode-4998")).toBe(
				true,
			);
		},
	);

	test("ACP and native extension catalogs keep short entries past 500 within the socket budget", async () => {
		const commands = Array.from({ length: 6000 }, (_, i) => ({
			name: `skill:fixture-${i}`,
			description: i < 1000 ? "Short" : "🎵".repeat(145),
			source: "skill",
		}));
		const controls = new AcpSessionControls();
		controls.update({
			sessionUpdate: "available_commands_update",
			availableCommands: commands,
		});
		const advertised = controls.catalog();
		expect(advertised.some((item) => item.name === "skill:fixture-999")).toBe(
			true,
		);
		expect(Buffer.byteLength(JSON.stringify(advertised))).toBeLessThanOrEqual(
			512 * 1024 + 1,
		);
		for (const harness of ["pi", "omp"]) {
			const response = await answerControl(
				{ kind: "commands" },
				{ pi: { getCommands: () => commands }, ctx: undefined, harness },
			);
			expect(
				Buffer.byteLength(JSON.stringify(response.commands)),
			).toBeLessThanOrEqual(512 * 1024 + 1);
			const catalogs = new Catalogs({
				version: async () => null,
				extension: async () => response,
				opencode: async () => ({ ok: true, body: [] }),
			});
			const catalog = await catalogs.list(agentRecord({ harness, cwd: null }));
			const entry = catalog.commands.find(
				(item) => item.name === "skill:fixture-999",
			);
			expect(entry?.skill).toBe(true);
			expect(!!entry?.terminalOnly).toBe(harness === "omp");
		}
	});

	test("ACP legacy thinking aliases do not appear as session modes", () => {
		const controls = new AcpSessionControls();
		const availableModes = [
			{ id: "off", name: "Thinking: off" },
			{ id: "high", name: "Thinking: high" },
		];
		const thinking = {
			id: "thinking",
			name: "Thinking",
			type: "select" as const,
			category: "thought_level" as const,
			currentValue: "off",
			options: availableModes
				.map(({ id, name }) => ({ value: id, name }))
				.reverse(),
		};
		controls.install({
			modes: { currentModeId: "off", availableModes },
			configOptions: [thinking],
		});
		expect(controls.modeChoices()).toEqual([]);
		expect(controls.commandChoices("effort").map(({ value }) => value)).toEqual(
			["high", "off"],
		);
		controls.update({
			sessionUpdate: "current_mode_update",
			currentModeId: "high",
		});
		controls.update({
			sessionUpdate: "config_option_update",
			configOptions: [],
		});
		expect(controls.modeChoices()).toEqual([]);

		const distinct = new AcpSessionControls();
		distinct.install({
			modes: {
				currentModeId: "off",
				availableModes: [
					{ id: "off", name: "Permission checks off" },
					{ id: "high", name: "High scrutiny" },
				],
			},
			configOptions: [thinking],
		});
		expect(distinct.modeChoices().map(({ label }) => label)).toEqual([
			"Permission checks off",
			"High scrutiny",
		]);
		expect(distinct.current("effort")).toBe("off");
	});
});
