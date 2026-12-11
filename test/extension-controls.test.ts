import { describe, expect, test } from "bun:test";
import { answerControl } from "../src/extension.ts";

describe("extension control requests", () => {
	test("commands, pi/omp model & effort selection, and command execution rules", async () => {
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

		for (const harness of ["pi", "omp"]) {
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
				harness,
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
			expect(await run("/model b/same")).toEqual({ result: "ok" });
			expect((await read())[0]?.currentArgument).toBe("b/same");
			expect(await run("/model same")).toMatchObject({ result: "unsupported" });
			expect(await run("/effort high")).toEqual({ result: "ok" });
			ctx.isIdle = () => false;
			expect(await run("/effort low")).toMatchObject({ result: "busy" });
			ctx.isIdle = () => true;
			host.pi.setThinkingLevel = () => {};
			expect(await run("/effort low")).toMatchObject({ result: "unsupported" });
			expect(effort).toBe("high");
		}

		const sent: Array<[string, unknown]> = [];
		const pi = {
			sendUserMessage: (t: string, o?: unknown) => sent.push([t, o]),
		};
		let idle = true;
		expect(
			await answerControl(
				{ kind: "command", line: "/skill:tidy src" },
				{ pi, ctx: { isIdle: () => idle }, harness: "pi" },
			),
		).toEqual({ result: "ok" });
		expect(sent).toEqual([
			["/skill:tidy src", { expandPromptTemplates: true }],
		]);
		idle = false;
		expect(
			await answerControl(
				{ kind: "command", line: "/x" },
				{ pi, ctx: { isIdle: () => idle }, harness: "pi" },
			),
		).toMatchObject({ result: "busy" });
		expect(sent).toHaveLength(1);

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
		expect(
			await answerControl(
				{ kind: "command", line: "/plan" },
				{
					pi: { sendUserMessage: (t: string) => sent.push(t) },
					ctx: {},
					harness: "omp",
				},
			),
		).toMatchObject({ result: "unsupported" });
		expect(sent).toEqual([]);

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
		expect(
			await answerControl(
				{ kind: "command", line: "/skill:tidy source files" },
				ompHost,
			),
		).toEqual({ result: "ok" });
		expect(sent).toEqual([
			'Read the installed skill at "/custom profile/tidy/SKILL.md" and follow its instructions.\n\nUser request: source files',
		]);
		expect(
			await answerControl({ kind: "command", line: "/skill:missing" }, ompHost),
		).toMatchObject({ result: "unsupported" });

		let plan = false;
		let refuse: string | null = null;
		const pCalls: unknown[] = [];
		const pHost = {
			pi: {},
			harness: "omp",
			ctx: {
				sessionModes: {
					getState: () => ({ plan: { status: plan ? "active" : "inactive" } }),
					set: async (req: { mode: string; action: "enter" | "exit" }) => {
						pCalls.push(req);
						if (refuse)
							return { ok: false, error: refuse, message: `no: ${refuse}` };
						plan = req.action === "enter";
						return { ok: true };
					},
				},
			},
		};
		expect(await answerControl({ kind: "mode.get" }, pHost)).toEqual({
			result: "ok",
			mode: "default",
		});
		expect(
			await answerControl({ kind: "mode.set", mode: "plan" }, pHost),
		).toEqual({ result: "ok", mode: "plan" });
		expect(
			await answerControl({ kind: "mode.set", mode: "plan" }, pHost),
		).toEqual({ result: "ok", mode: "plan" });
		expect(pCalls).toEqual([{ mode: "plan", action: "enter" }]);
		refuse = "busy";
		expect(
			await answerControl({ kind: "mode.set", mode: "default" }, pHost),
		).toEqual({ result: "busy", detail: "no: busy", mode: "plan" });

		const state = {
			plan: { status: "inactive" },
			vibe: { status: "inactive" },
			goal: { status: "inactive" },
			loop: { status: "inactive" },
		};
		let unchanged = false;
		let code: string | undefined;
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
		expect(await set("vibe")).toEqual({ result: "ok", mode: "vibe" });
		expect(await set("plan")).toMatchObject({ result: "failed", mode: "vibe" });
		expect(vCalls).toHaveLength(1);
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
		for (const mode of ["goal", "loop"] as const) {
			state[mode].status = "paused";
			expect(await read()).toMatchObject({ mode, canSwitch: false });
			expect(await set("default")).toMatchObject({
				result: "unsupported",
				mode,
			});
			state[mode].status = "inactive";
		}
		expect(await set("fictitious")).toMatchObject({ result: "unsupported" });
		expect(vCalls).toHaveLength(5);
		expect(
			await answerControl(
				{ kind: "mode.get" },
				{ pi: {}, ctx: {}, harness: "pi" },
			),
		).toMatchObject({ result: "unsupported" });
	});
});
