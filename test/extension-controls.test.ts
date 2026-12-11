import { describe, expect, test } from "bun:test";
import { answerControl } from "../src/extension.ts";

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
});
