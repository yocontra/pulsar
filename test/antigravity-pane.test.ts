import { describe, expect, test } from "bun:test";
import { appendFile, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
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

const rule = "─".repeat(80);
const idle = "? for shortcuts                        Gemini 3.1 Pro · low";
const read = (body: string, footer = idle, prefix = "") =>
	readScreen("antigravity", `${prefix}${rule}\n${body}\n${rule}\n${footer}\n`);

describe("native Antigravity terminal", () => {
	test("reads only the composer, including a multiline paste", () => {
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
	});
	test("a staged native attachment keeps an empty composer occupied", () => {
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
	});

	test("matches a word-wrapped paste without dropping characters or real line breaks", () => {
		expect(
			matchesAntigravityDraft(
				"one word\nwrap\nsecond\nline",
				"one word wrap\nsecond line",
			),
		).toBe(true);
		expect(matchesAntigravityDraft("word\nwrap", "wordwrap")).toBe(true);
		expect(matchesAntigravityDraft("one extra word", "one word")).toBe(false);
		expect(matchesAntigravityDraft("one two", "one\ntwo")).toBe(false);
		expect(matchesAntigravityDraft("one\ntwo\nextra", "one two")).toBe(false);
	});
	test("slash submission matches the whole composer even if history contains the proposed command", () => {
		const prefix = `/compact ${"A".repeat(90)}`;
		const line = `${prefix} expected`;
		const state = read(`> ${prefix} someone else's edit`, idle, `> ${line}\n`);
		expect(state.recognized).toBe(true);
		expect(matchesAntigravityDraft(state.draft, line)).toBe(false);
		expect(matchesAntigravityDraft(read(`> ${line}`).draft, line)).toBe(true);
	});

	test("Escape cancels only at a confirmed active turn", () => {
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
	test("limits targets to a parent's exact ID and pane and serializes that session", async () => {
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
		expect(hasAntigravityPane({ ...agent, meta: {} })).toBe(false);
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

test("native mode fallback requires one process and the selected active session", () => {
	const a = "a",
		b = "b",
		pid = 123;
	const source = (file: string, msg: string) =>
		`I1129 22:01:02.345678      49 ${file}.go:123] ${msg}\n`;
	const start = source(
		"server",
		"Starting language server process with pid 123",
	);
	const select = (id: string) =>
		source("server", `Starting conversation update stream for ${id}`);
	const set = (mode: string) =>
		source("manager", `SetCycleMode called: ${mode}`);
	const parse = (value: string) =>
		antigravitySettingsFromLog(value, a, pid)?.mode ?? null;
	expect(parse(start + set("plan") + select(a))).toBe("plan");
	expect(
		parse(
			start +
				set("auto") +
				source("manager", "auto mode is unavailable, falling back to default") +
				select(a),
		),
	).toBe("default");
	expect(parse(start + select(a) + set("accept-edits") + set(""))).toBe(
		"default",
	);
	expect(parse(start + select(b) + set("plan") + select(a))).toBeNull();
	expect(parse(start + select(a) + set("plan") + select(b))).toBeNull();
	expect(parse(start + select(a) + set("plan") + start)).toBeNull();
	expect(parse(start + select(a) + set("auto"))).toBe("auto");
	expect(parse(start + select(a) + set("future"))).toBeNull();
	expect(parse(`${start + select(a)}SetCycleMode called: plan\n`)).toBeNull();
	expect(parse(select(a) + set("plan"))).toBeNull();
});

test("native model and effort follow the exact selected conversation and provider label", () => {
	const stamp = "I1129 22:01:02.345678      49 ";
	const start = `${stamp}server.go:101] Starting language server process with pid 123\n`;
	const select = (id: string) =>
		stamp +
		"server.go:119] Starting conversation update stream for " +
		id +
		"\n";
	const model = (label: string) =>
		stamp +
		'model_config_manager.go:375] Propagating selected model override to backend: label="' +
		label +
		'"\n';
	const log =
		start +
		model("Gemini 3.1 Pro (Low)") +
		select("a") +
		model("Gemini 3.1 Pro (High)");
	expect(antigravitySettingsFromLog(log, "a", 123)).toMatchObject({
		model: "Gemini 3.1 Pro (High)",
		effort: "high",
	});
	expect(antigravitySettingsFromLog(log + select("b"), "b", 123)).toMatchObject(
		{ model: null, effort: null },
	);
	expect(
		antigravitySettingsFromLog(log + model("Orchestrator (Neon)"), "a", 123)
			?.effort,
	).toBeNull();
	expect(antigravitySettingsFromLog(log, "b", 123)).toBeNull();
});

test("long native logs resume at a complete record and discard a previous conversation's settings", async () => {
	const directory = await mkdtemp(join(tmpdir(), "pulsar-log-"));
	const file = join(directory, "cli.log");
	const stamp = "I1129 22:01:02.345678      49";
	const start = `${stamp} server.go:12] Starting language server process with pid 42\n`;
	const select = (id: string) =>
		`${stamp} server.go:15] Starting conversation update stream for ${id}\n`;
	const model = (label: string) =>
		`${stamp} model_config_manager.go:12] Propagating selected model override to backend: label="${label}"`;
	try {
		await writeFile(
			file,
			start +
				select("first") +
				model("First (Low)") +
				"\n" +
				"ignored log line\n".repeat(60000) +
				model("Second (High)"),
		);
		expect((await readAntigravitySettings(file, "first", 42))?.effort).toBe(
			"low",
		);
		await appendFile(file, "\n");
		expect((await readAntigravitySettings(file, "first", 42))?.effort).toBe(
			"high",
		);
		await appendFile(file, select("second"));
		expect(await readAntigravitySettings(file, "first", 42)).toBeNull();
		expect(
			(await readAntigravitySettings(file, "second", 42))?.model,
		).toBeNull();
		expect(await readAntigravitySettings(file, "second", 77)).toBeNull();
	} finally {
		await rm(directory, { recursive: true, force: true });
	}
});

test("native mode reads admin_controls_manager, conversation_manager, subagent streams, and skip-permissions", async () => {
	const pid = 4242;
	const root = "9418b371-bcd6-4902-b7c8-3b38cc2efc28";
	const root2 = "38bed7d5-f44d-48f9-b07e-514ac5e4b559";
	const sub = "0dd329c0-3e66-463e-a96c-ddf61b5f2258";
	const stamp = "I1210 12:00:00.123456      49 ";
	const line = (file: string, msg: string) =>
		`${stamp}${file}.go:100] ${msg}\n`;
	const resolver = line("resolver", "Model ID gemini not in local config");
	const start = line(
		"server",
		`Starting language server process with pid ${pid}`,
	);
	const setAdmin = (mode: string) =>
		line("admin_controls_manager", `SetCycleMode called: ${mode}`);
	const convMgr = (id: string) =>
		line("conversation_manager", `Streaming conversation ${id}`);
	const subStream = (id: string) =>
		line("server", `Starting conversation update stream for ${id}`);
	const model = (label: string) =>
		line(
			"model_config_manager",
			`Propagating selected model override to backend: label="${label}"`,
		);

	// 1. admin_controls_manager persists across conversation_manager root switches,
	// and subsequent server.go update streams for subagents do not clobber state.
	const log =
		resolver +
		start +
		setAdmin("auto") +
		convMgr(root) +
		model("Orchestrator (High)") +
		subStream(sub) +
		convMgr(root2) +
		subStream(sub);
	expect(antigravitySettingsFromLog(log, root2, pid)).toEqual({
		mode: "auto",
		model: null,
		effort: null,
	});
	expect(
		antigravitySettingsFromLog(
			resolver +
				start +
				setAdmin("auto") +
				convMgr(root) +
				model("Model (High)") +
				subStream(sub),
			root,
			pid,
		),
	).toEqual({
		mode: "auto",
		model: "Model (High)",
		effort: "high",
	});

	// 2. childIds suppresses subagent server.go stream switches even without conversation_manager.go.
	expect(
		antigravitySettingsFromLog(
			start +
				setAdmin("auto") +
				subStream(root) +
				model("Model (Low)") +
				subStream(sub),
			root,
			pid,
			{ childIds: new Set([sub]) },
		),
	).toEqual({
		mode: "auto",
		model: "Model (Low)",
		effort: "low",
	});

	// 3. overrides.go and session.go --dangerously-skip-permissions force mode = "auto".
	expect(
		antigravitySettingsFromLog(
			start +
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
			start +
				line(
					"session",
					"Print mode: --dangerously-skip-permissions set, auto-approving all tool permissions",
				) +
				subStream(root),
			root,
			pid,
		)?.mode,
	).toBe("auto");

	// 4. readAntigravitySettings handles resolver preamble before PID header and >8 MB logs.
	const directory = await mkdtemp(join(tmpdir(), "pulsar-ag-large-"));
	try {
		const file = join(directory, "cli-large.log");
		const preamble =
			resolver.repeat(3) +
			start +
			line(
				"overrides",
				"--dangerously-skip-permissions: auto-approving all tool permissions",
			) +
			setAdmin("auto") +
			convMgr(root);
		const filler = `${stamp}debug.go:1] ${"x".repeat(200)}\n`.repeat(45_000);
		await writeFile(file, preamble + filler + model("LargeLog (High)"));
		expect(await readAntigravitySettings(file, root, pid)).toEqual({
			mode: "auto",
			model: "LargeLog (High)",
			effort: "high",
		});
	} finally {
		await rm(directory, { recursive: true, force: true });
	}
});
