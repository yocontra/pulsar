import { describe, expect, test } from "bun:test";
import { answerControl } from "../src/extension.ts";

describe("extension control requests", () => {
	test("commands, pi model/effort selection & command execution rules", async () => {
		expect(
			await answerControl(
				{ kind: "commands" },
				{
					pi: {
						getCommands: () => [
							{
								name: "skill:tidy",
								description: "Tidy",
								source: "skill",
								sourceInfo: { path: "/w/SKILL.md" },
							},
							{ name: "deploy", source: "extension" },
						],
					},
					ctx: undefined,
					harness: "pi",
				},
			),
		).toEqual({
			result: "ok",
			commands: [
				{
					name: "skill:tidy",
					description: "Tidy",
					source: "skill",
					path: "/w/SKILL.md",
				},
				{
					name: "deploy",
					description: undefined,
					source: "extension",
					path: undefined,
				},
			],
		});

		const base = {
			id: "same",
			provider: "a",
			reasoning: true,
			thinking: { efforts: ["low", "high"] },
			thinkingLevelMap: { medium: null },
		};
		const other = { ...base, provider: "b" },
			ctx = {
				isIdle: () => true,
				model: base,
				modelRegistry: { getAvailable: () => [base, other] },
			};
		let effort = "low";
		const host = {
			ctx,
			harness: "pi",
			pi: {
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
		const read = async () =>
			(await answerControl({ kind: "commands" }, host)).commands as {
				name: string;
				currentArgument: string;
				argumentChoices: { value: string }[];
			}[];
		const run = (line: string) =>
			answerControl({ kind: "setting", line }, host);
		expect(
			(await read())
				.find((c) => c.name === "effort")
				?.argumentChoices.map((c) => c.value),
		).not.toContain("medium");
		expect([
			await run("/model b/same"),
			(await read())[0]?.currentArgument,
			await run("/model same"),
			await run("/effort high"),
		]).toMatchObject([
			{ result: "ok" },
			"b/same",
			{ result: "unsupported" },
			{ result: "ok" },
		]);
		ctx.isIdle = () => false;
		expect(await run("/effort low")).toMatchObject({ result: "busy" });
		ctx.isIdle = () => true;
		host.pi.setThinkingLevel = () => {};
		expect(await run("/effort low")).toMatchObject({ result: "unsupported" });
		expect(effort).toBe("high");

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

	test("omp skills, terminal-only commands, plan/Vibe modes & autonomous mode protection", async () => {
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
			await answerControl(
				{ kind: "command", line: "/plan" },
				{ ...ompHost, ctx: {} },
			),
			await answerControl({ kind: "command", line: "/skill:missing" }, ompHost),
			await answerControl(
				{ kind: "command", line: "/skill:tidy source files" },
				ompHost,
			),
		]).toMatchObject([
			{ result: "unsupported" },
			{ result: "unsupported" },
			{ result: "ok" },
		]);
		expect(sent).toEqual([
			'Read the installed skill at "/custom profile/tidy/SKILL.md" and follow its instructions.\n\nUser request: source files',
		]);

		const state = {
			plan: { status: "inactive" },
			vibe: { status: "inactive" },
			goal: { status: "inactive" },
			loop: { status: "inactive" },
		};
		let unchanged = false,
			code: string | undefined;
		const vCalls: Array<{ mode: "plan" | "vibe"; action: "enter" | "exit" }> =
			[];
		const vHost = {
			harness: "omp",
			pi: {},
			ctx: {
				sessionModes: {
					getState: () => state,
					set: async (req: (typeof vCalls)[number]) => {
						vCalls.push(req);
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
		expect(await set("plan")).toEqual({ result: "ok", mode: "plan" });
		expect(await set("plan")).toEqual({ result: "ok", mode: "plan" });
		expect(await set("default")).toEqual({ result: "ok", mode: "default" });
		expect(await set("vibe")).toEqual({ result: "ok", mode: "vibe" });
		expect(await set("plan")).toMatchObject({ result: "failed", mode: "vibe" });
		expect(await set("default")).toEqual({ result: "ok", mode: "default" });
		code = "busy";
		expect(await set("vibe")).toMatchObject({
			result: "busy",
			mode: "default",
		});
		code = "disabled";
		expect(await set("vibe")).toMatchObject({ result: "unsupported" });
		code = undefined;
		unchanged = true;
		expect(await set("vibe")).toMatchObject({
			result: "failed",
			mode: "default",
		});
		state.goal.status = "paused";
		expect([await read(), await set("default")]).toMatchObject([
			{ mode: "goal", canSwitch: false },
			{ result: "unsupported", mode: "goal" },
		]);
		expect(
			await answerControl(
				{ kind: "mode.get" },
				{ pi: {}, ctx: {}, harness: "pi" },
			),
		).toMatchObject({ result: "unsupported" });
	});
});
