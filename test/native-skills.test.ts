import { expect, test } from "bun:test";
import { mkdir, writeFile } from "node:fs/promises";
import { join } from "node:path";
import type { InvokeSkill } from "../src/service/antigravity-controls.ts";
import { Controls } from "../src/service/controls.ts";
import type { Agent } from "../src/types.ts";
import { withEnv, withTempDir } from "./helpers.ts";

const user = {
	kind: "human",
	login: "fixture",
	node: "phone",
	verified: true,
} as const;
const sid = "01234567-89ab-cdef-0123-456789abcdef";
const fixtureAgent = (harness: string, cwd: string) =>
	({
		id: `${harness}:${sid}`,
		harness,
		sessionId: sid,
		pid: 32045,
		status: "idle",
		registered: true,
		cwd,
		meta: {},
	}) as Agent;
const writeSkill = async (dir: string, name: string, flags = "") => {
	await mkdir(dir, { recursive: true });
	await writeFile(
		join(dir, "SKILL.md"),
		`---\nname: ${name}\ndescription: fixture\n${flags}---\nInstructions.`,
	);
};

test("Claude outside tmux requests only model-invocable skills from verified session", () =>
	withTempDir("pulsar-skill-", async (home) => {
		const conf = join(home, ".claude");
		await withEnv({ CLAUDE_CONFIG_DIR: conf }, async () => {
			const cwd = join(home, "work");
			await mkdir(cwd);
			const agent = fixtureAgent("claude", cwd);
			await mkdir(join(conf, "sessions"), { recursive: true });
			const rec = join(conf, "sessions", `${agent.pid}.json`);
			await writeFile(
				rec,
				JSON.stringify({
					pid: agent.pid,
					sessionId: sid,
					messagingSocketPath: "fixture",
				}),
			);
			for (const [name, flags] of [
				["working", ""],
				["manual", "disable-model-invocation: true\n"],
				["hidden", "user-invocable: false\n"],
				["disabled", ""],
			] as const)
				await writeSkill(join(conf, "skills", name), name, flags);
			await writeFile(
				join(conf, "settings.json"),
				JSON.stringify({ skillOverrides: { disabled: "off" } }),
			);

			const messages: string[] = [];
			const invokeSkill: InvokeSkill = async (target, body, who) => {
				expect([who, target]).toEqual([user, agent]);
				messages.push(body);
				return { result: "ok", via: "inbox" };
			};
			const controls = new Controls({
				lookup: () => agent,
				sessions: { extensionFor: () => undefined },
				invokeSkill,
				ports: { pane: async () => null },
				catalog: { home: () => home, version: async () => null },
			});
			const cat = await controls.commands(agent.id);
			expect([
				cat.runnable,
				cat.commands.filter((c) => !c.terminalOnly).map((c) => c.name),
			]).toEqual([true, ["working"]]);
			for (const name of ["manual", "disabled", "hidden", "unknown"])
				expect((await controls.run(agent, `/${name}`, user)).result).toBe(
					"unsupported",
				);
			expect((await controls.run(agent, "/working")).result).toBe("blocked");
			expect((await controls.run(agent, "/working alpha", user)).result).toBe(
				"ok",
			);
			expect(messages).toEqual([expect.stringContaining('arguments "alpha"')]);
			await writeFile(
				rec,
				JSON.stringify({
					pid: agent.pid,
					sessionId: "wrong",
					messagingSocketPath: "fixture",
				}),
			);
			expect((await controls.run(agent, "/working", user)).result).toBe(
				"unsupported",
			);
		});
	}));

test("Codex outside tmux sends typed skill to exact loaded thread", () =>
	withTempDir("pulsar-skill-", async (home) => {
		const agent = fixtureAgent("codex", home);
		for (const name of ["working", "disabled", "ambiguous"])
			await writeSkill(join(home, ".codex", "skills", name), name);
		let status = "idle";
		let actualId = sid;
		const mutations: Array<[string, unknown]> = [];
		const path = join(home, ".codex", "skills", "working", "SKILL.md");
		const controls = new Controls({
			lookup: () => agent,
			sessions: { extensionFor: () => undefined },
			ports: {
				pane: async () => null,
				codex: async (calls) =>
					calls.map(([method, p]) => {
						if (method === "thread/read")
							return {
								thread: { id: actualId, cwd: home, status: { type: status } },
							};
						if (method === "skills/list")
							return {
								data: [
									{
										cwd: home,
										skills: [
											{ name: "working", path, enabled: true },
											{ name: "disabled", path, enabled: false },
											{ name: "ambiguous", path, enabled: true },
											{ name: "ambiguous", path: `${path}2`, enabled: true },
										],
									},
								],
							};
						mutations.push([method, p]);
						return { queuedSubmission: { id: "queue" } };
					}),
			},
			catalog: { home: () => home, version: async () => null },
		});
		expect(
			(await controls.commands(agent.id)).commands
				.filter((c) => c.skill && !c.terminalOnly)
				.map((c) => c.name),
		).toEqual(["working"]);
		expect(
			(await controls.run(agent, "/working --selector test", user)).result,
		).toBe("ok");
		status = "active";
		expect((await controls.run(agent, "/working", user)).result).toBe("ok");
		expect(mutations.map(([m]) => m)).toEqual([
			"thread/queue/add",
			"thread/queue/add",
		]);
		expect(mutations[0]?.[1]).toMatchObject({
			threadId: sid,
			input: [
				{ type: "text", text: "$working --selector test" },
				{ type: "skill", name: "working", path },
			],
		});
		status = "notLoaded";
		expect((await controls.run(agent, "/working", user)).result).toBe(
			"unsupported",
		);
		status = "idle";
		actualId = "wrong";
		expect((await controls.run(agent, "/working", user)).result).toBe(
			"unsupported",
		);
		expect(mutations).toHaveLength(2);
	}));
