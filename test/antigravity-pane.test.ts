import { describe, expect, test } from "bun:test";
import { appendFile, writeFile } from "node:fs/promises";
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

const rule = "─".repeat(80);
const idle = "? for shortcuts                        Gemini 3.1 Pro · low";
const read = (body: string, footer = idle, prefix = "") =>
	readScreen("antigravity", `${prefix}${rule}\n${body}\n${rule}\n${footer}\n`);

describe("native Antigravity terminal", () => {
	test("reads composer, placeholders, staged attachments, slash completion & active turn cancel", () => {
		expect(read(">")).toMatchObject({ input: "empty", mode: "default" });
		expect(read("> text   \n  second    \n  third")).toMatchObject({
			input: "draft",
			draft: "text\nsecond\nthird",
		});
		const hint = "Plan mode: research & plan only (shift+tab to cycle)";
		const plan =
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
		expect(read("Approve this command?")).toMatchObject({ recognized: false });

		for (const panel of [
			"  ▸ 📎 1 media attached (file, 73 B, image/png)  (ctrl+o to expand)\n",
			"  ▸ 📎 1 med\n",
			"  ▾ 📎 1 Media(s) attached\n    1. file · 73 B · image/png\n  (ctrl+o to collapse)\n",
		]) {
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
		}

		expect(
			matchesAntigravityDraft(
				"one word\nwrap\nsecond\nline",
				"one word wrap\nsecond line",
			),
		).toBe(true);
		expect(matchesAntigravityDraft("word\nwrap", "wordwrap")).toBe(true);
		for (const [d, e] of [
			["one extra word", "one word"],
			["one two", "one\ntwo"],
			["one\ntwo\nextra", "one two"],
		] as const)
			expect(matchesAntigravityDraft(d, e)).toBe(false);

		const prefix = `/compact ${"A".repeat(90)}`;
		const line = `${prefix} expected`;
		const state = read(`> ${prefix} someone else's edit`, idle, `> ${line}\n`);
		expect(state.recognized).toBe(true);
		expect([
			matchesAntigravityDraft(state.draft, line),
			matchesAntigravityDraft(read(`> ${line}`).draft, line),
		]).toEqual([false, true]);

		const cancel = "esc to cancel                        Gemini 3.1 Pro · low";
		expect(read(">", cancel, "⡿  Generating...\n")).toMatchObject({
			busy: true,
			input: "empty",
		});
		expect(read(">", cancel)).toMatchObject({ recognized: false });
		expect(read("> draft", cancel, "⡿  Generating...\n")).toMatchObject({
			busy: true,
			input: "draft",
		});
		expect(
			readScreen(
				"antigravity",
				`${rule}\n> /agents\n${rule}\n> /agents   List agents\n  ↑/↓ Navigate · enter Select · tab Complete\n${cancel}`,
			),
		).toMatchObject({ draft: "/agents" });
	});

	test("targets exact parent pane and serializes pane work", async () => {
		const agent = {
			pid: 12,
			sessionId: "abcdef12-3456-7890-abcd-ef1234567890",
			meta: { tmux: "%1" },
		} as unknown as Agent;
		expect([
			hasAntigravityPane(agent),
			hasAntigravityPane({
				...agent,
				meta: { ...agent.meta, subagentOf: "parent" },
			}),
			hasAntigravityPane({ ...agent, sessionId: "pid:12" }),
			hasAntigravityPane({ ...agent, meta: {} }),
		]).toEqual([true, false, false, false]);
		const order: string[] = [];
		const gate = Promise.withResolvers<void>();
		const first = withAntigravityPane("test", async () => {
			await gate.promise;
			order.push("a");
		});
		const second = withAntigravityPane("test", async () => {
			order.push("b");
		});
		gate.resolve();
		await Promise.all([first, second]);
		expect(order).toEqual(["a", "b"]);
	});
});

test("native log parsing tracks mode, model, effort, skip-permissions & long/large files", async () => {
	const stamp = "I1129 22:01:02.345678      49 ";
	const line = (file: string, msg: string) =>
		`${stamp}${file}.go:100] ${msg}\n`;
	const start = (pid = 123) =>
		line("server", `Starting language server process with pid ${pid}`);
	const select = (id: string) =>
		line("server", `Starting conversation update stream for ${id}`);
	const set = (mode: string) => line("manager", `SetCycleMode called: ${mode}`);
	const model = (label: string) =>
		line(
			"model_config_manager",
			`Propagating selected model override to backend: label="${label}"`,
		);
	const parse = (v: string) =>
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
	expect(parse(start() + select("a") + set("accept-edits") + set(""))).toBe(
		"default",
	);
	expect(parse(start() + select("a") + set("auto"))).toBe("auto");
	for (const bad of [
		start() + select("b") + set("plan") + select("a"),
		start() + select("a") + set("plan") + select("b"),
		start() + select("a") + set("plan") + start(),
		start() + select("a") + set("future"),
		`${start()}${select("a")}SetCycleMode called: plan\n`,
		select("a") + set("plan"),
	])
		expect(parse(bad)).toBeNull();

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
	expect(
		antigravitySettingsFromLog(mLog + model("Orchestrator (Neon)"), "a", 123)
			?.effort,
	).toBeNull();
	expect(antigravitySettingsFromLog(mLog, "b", 123)).toBeNull();

	const pid = 4242;
	const [root, root2, sub] = [
		"9418b371-bcd6-4902-b7c8-3b38cc2efc28",
		"38bed7d5-f44d-48f9-b07e-514ac5e4b559",
		"0dd329c0-3e66-463e-a96c-ddf61b5f2258",
	];
	const resolver = line("resolver", "Model ID gemini not in local config");
	const setAdmin = (mode: string) =>
		line("admin_controls_manager", `SetCycleMode called: ${mode}`);
	const convMgr = (id: string) =>
		line("conversation_manager", `Streaming conversation ${id}`);
	expect(
		antigravitySettingsFromLog(
			resolver +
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
			resolver +
				start(pid) +
				setAdmin("auto") +
				convMgr(root) +
				model("Model (High)") +
				select(sub),
			root,
			pid,
		),
	).toEqual({ mode: "auto", model: "Model (High)", effort: "high" });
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
	expect(
		antigravitySettingsFromLog(
			start(pid) +
				line(
					"session",
					"Print mode: --dangerously-skip-permissions set, auto-approving all tool permissions",
				) +
				select(root),
			root,
			pid,
		)?.mode,
	).toBe("auto");

	await withTempDir("pulsar-ag-log-", async (dir) => {
		const f1 = join(dir, "cli.log");
		await writeFile(
			f1,
			`${start(42)}${select("first")}${model("First (Low)")}\n${"ignored log line\n".repeat(60000)}${model("Second (High)").trimEnd()}`,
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
		expect((await readAntigravitySettings(f1, "second", 42))?.model).toBeNull();
		expect(await readAntigravitySettings(f1, "second", 77)).toBeNull();

		const f2 = join(dir, "cli-large.log");
		const preamble =
			resolver.repeat(3) +
			start(pid) +
			line(
				"overrides",
				"--dangerously-skip-permissions: auto-approving all tool permissions",
			) +
			setAdmin("auto") +
			convMgr(root);
		const filler = `${stamp}debug.go:1] ${"x".repeat(200)}\n`.repeat(45_000);
		await writeFile(f2, preamble + filler + model("LargeLog (High)"));
		expect(await readAntigravitySettings(f2, root, pid)).toEqual({
			mode: "auto",
			model: "LargeLog (High)",
			effort: "high",
		});
	});
});
