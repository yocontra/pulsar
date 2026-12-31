import { describe, expect, test } from "bun:test";
import { appendFile, truncate, writeFile } from "node:fs/promises";
import { join } from "node:path";
import {
	antigravitySettingsFromLog,
	readAntigravitySettings,
} from "../src/harnesses/antigravity-mode.ts";
import {
	hasAntigravityPane,
	matchesAntigravityDraft,
	withAntigravityPane,
} from "../src/harnesses/antigravity-pane.ts";
import { readScreen } from "../src/harnesses/screens.ts";
import type { Agent } from "../src/types.ts";
import { withTempDir } from "./helpers.ts";

const rule = "─".repeat(80),
	idle = "? for shortcuts                        Gemini 3.1 Pro · low",
	read = (body: string, footer = idle, prefix = "") =>
		readScreen(
			"antigravity",
			`${prefix}${rule}\n${body}\n${rule}\n${footer}\n`,
		);

describe("native Antigravity terminal", () => {
	test("reads composer, placeholders, staged attachments, slash completion & active turn cancel", () => {
		expect(read(">")).toMatchObject({ input: "empty", mode: "default" });
		expect(read("> text   \n  second")).toMatchObject({
			input: "draft",
			draft: "text\nsecond",
		});
		const hint = "Plan mode: research & plan only (shift+tab to cycle)",
			plan =
				"? for shortcuts                           plan · Gemini 3.1 Pro · low";
		expect(read(`> ${hint}`, plan)).toMatchObject({
			input: "draft",
			mode: "plan",
		});
		expect(read(`> \x1b[90m${hint}\x1b[39m   `, plan)).toMatchObject({
			input: "empty",
			mode: "plan",
		});
		expect(
			read(
				"> \x1b[90mAuto mode: edits & safe commands auto-approved (shift+tab to cycle)\x1b[39m",
				"? for shortcuts         auto · Model · low",
			),
		).toMatchObject({ mode: "auto", input: "empty" });
		expect(read("Approve this command?").recognized).toBe(false);

		const panel =
			"  ▸ 📎 1 media attached (file, 73 B, image/png)  (ctrl+o to expand)\n";
		expect(read(">", idle, panel)).toMatchObject({
			recognized: true,
			input: "draft",
		});
		expect(read("> /compact", idle, panel).draft).toBeUndefined();
		expect(
			matchesAntigravityDraft(
				read("> Check this", idle, panel).draft,
				"Check this",
			),
		).toBe(false);

		expect(
			matchesAntigravityDraft(
				"one word\nwrap\nsecond\nline",
				"one word wrap\nsecond line",
			),
		).toBe(true);
		const prefix = `/compact ${"A".repeat(90)}`,
			line = `${prefix} expected`,
			state = read(`> ${prefix} someone else's edit`, idle, `> ${line}\n`);
		expect([
			state.recognized,
			matchesAntigravityDraft(state.draft, line),
			matchesAntigravityDraft(read(`> ${line}`).draft, line),
		]).toEqual([true, false, true]);

		const cancel = "esc to cancel                        Gemini 3.1 Pro · low";
		expect(read(">", cancel, "⡿  Generating...\n")).toMatchObject({
			busy: true,
			input: "empty",
		});
		expect(
			readScreen(
				"antigravity",
				`${rule}\n> /agents\n${rule}\n> /agents   List agents\n  ↑/↓ Navigate · enter Select · tab Complete\n${cancel}`,
			).draft,
		).toBe("/agents");
	});

	test("targets exact parent pane and serializes pane work", async () => {
		const agent = {
			pid: 12,
			sessionId: "abcdef12-3456-7890-abcd-ef1234567890",
			meta: { tmux: "%1" },
		} as unknown as Agent;
		expect(hasAntigravityPane(agent)).toBe(true);
		expect(
			hasAntigravityPane({
				...agent,
				meta: { ...agent.meta, subagentOf: "parent" },
			}),
		).toBe(false);
		expect(hasAntigravityPane({ ...agent, sessionId: "pid:12" })).toBe(false);
		const order: string[] = [],
			gate = Promise.withResolvers<void>(),
			first = withAntigravityPane("test", async () => {
				await gate.promise;
				order.push("a");
			}),
			second = withAntigravityPane("test", async () => {
				order.push("b");
			});
		gate.resolve();
		await Promise.all([first, second]);
		expect(order).toEqual(["a", "b"]);
	});
});

test("native log parsing tracks mode, model, effort, skip-permissions & large files", async () => {
	const stamp = "I1129 22:01:02.345678      49 ",
		line = (file: string, msg: string) => `${stamp}${file}.go:100] ${msg}\n`,
		start = (pid = 123) =>
			line("server", `Starting language server process with pid ${pid}`),
		select = (id: string) =>
			line("server", `Starting conversation update stream for ${id}`),
		set = (mode: string) => line("manager", `SetCycleMode called: ${mode}`),
		model = (label: string) =>
			line(
				"model_config_manager",
				`Propagating selected model override to backend: label="${label}"`,
			),
		parse = (v: string) =>
			antigravitySettingsFromLog(v, "a", 123)?.mode ?? null;

	expect(parse(start() + set("plan") + select("a"))).toBe("plan");
	expect(
		parse(
			start() +
				set("auto") +
				line("manager", "auto mode is unavailable, falling back to default") +
				select("a"),
		),
	).toBe("default");
	expect(parse(start() + select("a") + set("plan") + select("b"))).toBeNull();

	const mLog =
		start() +
		model("Gemini 3.1 Pro (Low)") +
		select("a") +
		model("Gemini 3.1 Pro (High)");
	expect(antigravitySettingsFromLog(mLog, "a", 123)).toMatchObject({
		model: "Gemini 3.1 Pro (High)",
		effort: "high",
	});
	expect(
		antigravitySettingsFromLog(mLog + select("b"), "b", 123),
	).toMatchObject({ model: null, effort: null });

	const pid = 4242,
		[root, root2, sub] = [
			"9418b371-bcd6-4902-b7c8-3b38cc2efc28",
			"38bed7d5-f44d-48f9-b07e-514ac5e4b559",
			"0dd329c0-3e66-463e-a96c-ddf61b5f2258",
		],
		setAdmin = (mode: string) =>
			line("admin_controls_manager", `SetCycleMode called: ${mode}`),
		convMgr = (id: string) =>
			line("conversation_manager", `Streaming conversation ${id}`);
	expect(
		antigravitySettingsFromLog(
			start(pid) +
				setAdmin("auto") +
				convMgr(root) +
				model("Orchestrator (High)") +
				select(sub) +
				convMgr(root2) +
				select(sub),
			root2,
			pid,
		),
	).toEqual({ mode: "auto", model: null, effort: null });
	expect(
		antigravitySettingsFromLog(
			start(pid) +
				setAdmin("auto") +
				select(root) +
				model("Model (Low)") +
				select(sub),
			root,
			pid,
			{ childIds: new Set([sub]) },
		),
	).toEqual({ mode: "auto", model: "Model (Low)", effort: "low" });
	expect(
		antigravitySettingsFromLog(
			start(pid) +
				line(
					"overrides",
					"--dangerously-skip-permissions: auto-approving all tool permissions",
				) +
				convMgr(root),
			root,
			pid,
		)?.mode,
	).toBe("auto");

	await withTempDir("pulsar-ag-log-", async (dir) => {
		const f1 = join(dir, "cli.log");
		await writeFile(
			f1,
			`${start(42)}${select("first")}${model("First (Low)")}\n${"ignored log line\n".repeat(45_000)}${model("Second (High)").trimEnd()}`,
		);
		expect((await readAntigravitySettings(f1, "first", 42))?.effort).toBe(
			"low",
		);
		await appendFile(f1, "\n");
		expect((await readAntigravitySettings(f1, "first", 42))?.effort).toBe(
			"high",
		);
		await appendFile(f1, select("second"));
		expect(await readAntigravitySettings(f1, "first", 42)).toBeNull();

		// A new subagent makes Pulsar read a long log again from its start.
		const f2 = join(dir, "long.log");
		const filler = "ignored log line\n".repeat(560_000);
		await writeFile(
			f2,
			`${start(42)}${setAdmin("auto")}${select("first")}${filler}${setAdmin("plan")}${filler}`,
		);
		for (const childIds of [new Set<string>(), new Set(["child"])])
			expect(
				(await readAntigravitySettings(f2, "first", 42, { childIds }))?.mode,
			).toBe("plan");

		// A range that is too long to read leaves the mode unknown, not old.
		const f3 = join(dir, "huge.log");
		await writeFile(f3, `${start(42)}${setAdmin("auto")}${select("first")}`);
		await truncate(f3, 70 * 1024 * 1024);
		await appendFile(f3, `\n${"ignored log line\n".repeat(10)}`);
		expect(await readAntigravitySettings(f3, "first", 42)).toMatchObject({
			mode: null,
			model: null,
		});
	});
});
