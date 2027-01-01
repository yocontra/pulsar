import { describe, expect, test } from "bun:test";
import { answerControl } from "../src/extension.ts";
import type { SessionModeRequest } from "../src/extension-controls.ts";

describe("extension control requests", () => {
	test("commands, pi model/effort selection & command execution rules", async () => {
		const base = {
			id: "same",
			provider: "a",
			reasoning: true,
			thinking: { efforts: ["low", "high"] },
			thinkingLevelMap: { medium: null },
		};
		const other = { ...base, provider: "b" };
		const ctx = {
			isIdle: () => true,
			model: base,
			modelRegistry: { getAvailable: () => [base, other] },
		};
		let effort = "low";
		const host = {
			ctx,
			harness: "pi",
			pi: {
				getCommands: () => [
					{
						name: "skill:tidy",
						description: "Tidy",
						source: "skill",
						sourceInfo: { path: "/w/SKILL.md" },
					},
				],
				setModel: async (selected: typeof base) => {
					ctx.model = selected;
					return true;
				},
				getThinkingLevel: () => effort,
				setThinkingLevel: (v: string) => {
					effort = v;
				},
			},
		};
		const run = (line: string) =>
			answerControl({ kind: "setting", line }, host);
		const catalog = (await answerControl({ kind: "commands" }, host))
			.commands as {
			name: string;
			argumentChoices?: { value: string }[];
		}[];
		expect(catalog.find((c) => c.name === "skill:tidy")).toMatchObject({
			path: "/w/SKILL.md",
		});
		expect(
			catalog
				.find((c) => c.name === "effort")
				?.argumentChoices?.map((c) => c.value),
		).not.toContain("medium");
		expect([
			await run("/model b/same"),
			await run("/model same"),
			await run("/effort high"),
		]).toMatchObject([
			{ result: "ok" },
			{ result: "unsupported" },
			{ result: "ok" },
		]);
		ctx.isIdle = () => false;
		expect(await run("/effort low")).toMatchObject({ result: "busy" });
		ctx.isIdle = () => true;
		host.pi.setThinkingLevel = () => {};
		expect(await run("/effort low")).toMatchObject({ result: "unsupported" });

		const sent: Array<[string, unknown]> = [];
		let idle = true;
		const pi = {
			sendUserMessage: (t: string, o?: unknown) => {
				sent.push([t, o]);
			},
		};
		expect(
			await answerControl(
				{ kind: "command", line: "/skill:tidy src" },
				{ pi, ctx: { isIdle: () => idle }, harness: "pi" },
			),
		).toEqual({ result: "ok" });
		idle = false;
		expect(
			await answerControl(
				{ kind: "command", line: "/x" },
				{ pi, ctx: { isIdle: () => idle }, harness: "pi" },
			),
		).toMatchObject({ result: "busy" });
		expect(sent).toEqual([
			["/skill:tidy src", { expandPromptTemplates: true }],
		]);

		let longIdle = true;
		expect(
			await answerControl(
				{ kind: "command", line: "/test" },
				{
					harness: "pi",
					ctx: { isIdle: () => longIdle },
					pi: {
						sendUserMessage: () => {
							longIdle = false;
							return new Promise<void>(() => {});
						},
					},
				},
			),
		).toEqual({ result: "ok" });
	});

	test("omp skills, plan/Vibe modes & autonomous mode protection", async () => {
		const sent: string[] = [];
		const ompHost = {
			harness: "omp",
			ctx: { isIdle: () => true },
			pi: {
				getCommands: () => [
					{
						name: "skill:tidy",
						source: "skill",
						path: "/custom profile/tidy/SKILL.md",
					},
				],
				sendUserMessage: (s: string) => sent.push(s),
			},
		};
		expect([
			await answerControl({ kind: "command", line: "/skill:missing" }, ompHost),
			await answerControl(
				{ kind: "command", line: "/skill:tidy source files" },
				ompHost,
			),
		]).toMatchObject([{ result: "unsupported" }, { result: "ok" }]);
		expect(sent).toEqual([
			'Read the installed skill at "/custom profile/tidy/SKILL.md" and follow its instructions.\n\nUser request: source files',
		]);

		const state = {
			plan: { status: "inactive" },
			vibe: { status: "inactive" },
			goal: { status: "inactive" },
			loop: { status: "inactive" },
		};
		let unchanged = false;
		let code: string | undefined;
		const vHost = {
			harness: "omp",
			pi: {},
			ctx: {
				sessionModes: {
					getState: () => state,
					set: async (req: {
						mode: "plan" | "vibe";
						action: "enter" | "exit";
					}) => {
						if (code) return { ok: false, code };
						if (!unchanged)
							state[req.mode].status =
								req.action === "enter" ? "active" : "inactive";
						return { ok: true };
					},
				},
			},
		};
		const read = () => answerControl({ kind: "mode.get" }, vHost);
		const set = (mode: string) =>
			answerControl(
				{ kind: mode === "vibe" ? "mode.vibe.set" : "mode.set", mode },
				vHost,
			);
		expect(await read()).toEqual({ result: "ok", mode: "default", vibe: true });
		for (const [m, nextCode, nextUnchanged, want] of [
			["plan", undefined, false, { result: "ok", mode: "plan" }],
			["default", undefined, false, { result: "ok", mode: "default" }],
			["vibe", undefined, false, { result: "ok", mode: "vibe" }],
			["plan", undefined, false, { result: "failed", mode: "vibe" }],
			["default", undefined, false, { result: "ok", mode: "default" }],
			["vibe", "busy", false, { result: "busy" }],
			["vibe", "disabled", false, { result: "unsupported" }],
			["vibe", undefined, true, { result: "failed" }],
		] as const) {
			code = nextCode;
			unchanged = nextUnchanged;
			expect(await set(m)).toMatchObject(want);
		}
		state.goal.status = "new-status";
		expect(await read()).toMatchObject({ result: "unsupported" });
		state.goal.status = "paused";
		expect([
			await read(),
			await set("default"),
			await answerControl(
				{ kind: "mode.get" },
				{ pi: {}, ctx: {}, harness: "pi" },
			),
		]).toMatchObject([
			{ mode: "goal", canSwitch: false },
			{ result: "unsupported", mode: "goal" },
			{ result: "unsupported" },
		]);
	});

	test("nativeBuiltins feature detection and builtin execution for OMP and Pi", async () => {
		let name = "";
		let nameChanged = 0;
		let idle = true;
		let compacted = "";
		const cancelled: string[] = [];
		const sent: string[] = [];
		const modeCalls: unknown[] = [];
		const state: Record<
			string,
			{ status: string; objective?: string; prompt?: string }
		> = {
			plan: { status: "inactive" },
			vibe: { status: "inactive" },
			goal: { status: "inactive" },
			loop: { status: "inactive" },
		};
		const ompHost = {
			harness: "omp",
			onNameChanged: () => {
				nameChanged++;
			},
			pi: {
				getSessionName: () => name,
				setSessionName: async (next: string) => {
					name = next;
				},
				getActiveTools: () => ["read", "edit", "bash"],
				getThinkingLevel: () => "high",
				sendUserMessage: (text: string) => {
					sent.push(text);
				},
			},
			ctx: {
				isIdle: () => idle,
				model: { id: "claude-sonnet", provider: "anthropic" },
				compact: async (instr?: string | Record<string, unknown>) => {
					compacted = String(instr ?? "default");
				},
				getContextUsage: () => ({
					tokens: 4000,
					contextWindow: 200000,
					percent: 2,
				}),
				sessionManager: {
					getSessionId: () => "ses-1",
					getSessionName: () => name,
				},
				getAsyncJobSnapshot: () => ({
					running: [{ id: "j1", type: "task", label: "build" }],
				}),
				cancelAsyncJob: (id: string) => {
					cancelled.push(id);
					return id === "j1";
				},
				sessionModes: {
					getState: () => state,
					set: async (req: SessionModeRequest) => {
						modeCalls.push(req);
						const m = req.mode;
						const action = req.action;
						if (action === "enter") {
							state[m] = {
								status: "active",
								...(req.objective ? { objective: req.objective } : {}),
								...(req.prompt ? { prompt: req.prompt } : {}),
							};
						} else if (action === "pause") {
							state[m] = { ...state[m]!, status: "paused" };
						} else if (action === "resume") {
							state[m] = { ...state[m]!, status: "active" };
						} else {
							state[m] = { status: "inactive" };
						}
						return { ok: true };
					},
				},
			},
		};

		const catalog = await answerControl({ kind: "commands" }, ompHost);
		expect(catalog.nativeBuiltins).toEqual([
			"rename",
			"compact",
			"plan",
			"vibe",
			"goal",
			"loop",
			"context",
			"session",
			"jobs",
			"tools",
		]);

		const run = (line: string) =>
			answerControl({ kind: "builtin", line }, ompHost);

		expect(await run("/rename Release Prep")).toMatchObject({ result: "ok" });
		expect(name).toBe("Release Prep");
		expect(nameChanged).toBe(1);
		expect(await run("/name Nope")).toMatchObject({ result: "unsupported" });

		expect(await run("/compact keep API")).toMatchObject({ result: "ok" });
		expect(compacted).toBe("keep API");

		expect(await run("/plan draft design")).toMatchObject({ result: "ok" });
		expect(sent).toEqual(["draft design"]);
		expect(await run("/plan exit")).toMatchObject({ result: "ok" });

		expect(await run("/vibe")).toMatchObject({
			result: "ok",
			detail: "Entered vibe mode.",
		});
		expect(await run("/vibe")).toMatchObject({
			result: "ok",
			detail: "Exited vibe mode.",
		});

		expect(await run("/goal")).toMatchObject({
			result: "ok",
			detail: "No active Goal.",
		});
		expect(await run("/goal set Ship v3")).toMatchObject({ result: "ok" });
		expect(await run("/goal status")).toMatchObject({
			result: "ok",
			detail: expect.stringContaining("Ship v3"),
		});
		expect(await run("/goal pause")).toMatchObject({ result: "ok" });
		expect(await run("/goal resume")).toMatchObject({ result: "ok" });
		expect(await run("/goal drop")).toMatchObject({ result: "ok" });

		expect(await run("/loop")).toMatchObject({
			result: "ok",
			detail: "No active Loop.",
		});
		expect(await run("/loop watch CI")).toMatchObject({ result: "ok" });
		expect(await run("/loop status")).toMatchObject({
			result: "ok",
			detail: expect.stringContaining("watch CI"),
		});
		expect(await run("/loop exit")).toMatchObject({ result: "ok" });

		expect(await run("/context")).toMatchObject({
			result: "ok",
			detail: expect.stringContaining("2% used"),
		});
		expect(await run("/session")).toMatchObject({
			result: "ok",
			detail: expect.stringContaining("anthropic/claude-sonnet"),
		});
		expect(await run("/jobs")).toMatchObject({
			result: "ok",
			detail: expect.stringContaining("j1: build"),
		});
		expect(await run("/jobs kill j1")).toMatchObject({ result: "ok" });
		expect(cancelled).toEqual(["j1"]);
		expect(await run("/tools")).toMatchObject({
			result: "ok",
			detail: "read, edit, bash",
		});

		idle = false;
		expect(await run("/compact")).toMatchObject({ result: "busy" });
		expect(await run("/goal ship")).toMatchObject({ result: "busy" });
		expect(await run("/context")).toMatchObject({ result: "ok" });

		const piHost = {
			harness: "pi",
			pi: {
				setSessionName: async (next: string) => {
					name = next;
				},
			},
			ctx: {
				isIdle: () => true,
				compact: async () => {},
				sessionManager: { getSessionId: () => "pi-1" },
			},
		};
		const piCat = await answerControl({ kind: "commands" }, piHost);
		expect(piCat.nativeBuiltins).toEqual(["name", "compact", "session"]);
		expect(
			await answerControl({ kind: "builtin", line: "/name Pi Note" }, piHost),
		).toMatchObject({ result: "ok", detail: "Session renamed to Pi Note" });
		expect(
			await answerControl({ kind: "builtin", line: "/rename Pi Note" }, piHost),
		).toMatchObject({ result: "unsupported" });
		expect(
			await answerControl({ kind: "builtin", line: "/jobs" }, piHost),
		).toMatchObject({ result: "unsupported" });
	});
});
