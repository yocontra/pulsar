import { afterEach, beforeEach, expect, test } from "bun:test";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { delimiter, join } from "node:path";
import { antigravityCommands } from "../src/harnesses/antigravity-commands.ts";
import { antigravityControlEntries } from "../src/service/antigravity-controls.ts";
import { Controls } from "../src/service/controls.ts";
import { agentRecord } from "./subagent-fixtures.ts";

let home: string;
let cwd: string;
let origPath: string | undefined;
beforeEach(async () => {
	origPath = process.env.PATH;
	home = await mkdtemp(join(tmpdir(), "pulsar-agy-skills-"));
	cwd = join(home, "bluepeak", "src");
	await mkdir(cwd, { recursive: true });
	await mkdir(join(home, "bluepeak", ".git"));
	const binDir = join(home, "bin");
	await mkdir(binDir, { recursive: true });
	await writeFile(
		join(binDir, "agy"),
		`#!/bin/sh
if [ "$1" = "plugin" ]; then
  echo '[]'
  exit 0
fi
exit 0
`,
		{ mode: 0o755 },
	);
	process.env.PATH = origPath ? `${binDir}${delimiter}${origPath}` : binDir;
});
afterEach(async () => {
	process.env.PATH = origPath;
	await rm(home, { recursive: true, force: true });
});

async function skill(parent: string, folder: string, name = folder) {
	const dir = join(parent, folder);
	await mkdir(dir, { recursive: true });
	await writeFile(
		join(dir, "SKILL.md"),
		`---\nname: ${name}\ndescription: Run ${name}\n---\nInstructions`,
	);
	return join(dir, "SKILL.md");
}

test("manifest paths select nested skills and preserve inherited exclusions", async () => {
	const root = join(home, "bluepeak", ".agents");
	const folder = join(root, "skills");
	const file = await skill(folder, "database/migrate", "run-migration");
	await skill(folder, "database/hidden");
	await skill(folder, "database/unlisted");
	await skill(root, "outside");
	await writeFile(
		join(root, "team.json"),
		JSON.stringify({
			entries: [
				{
					path: ".agents/skills",
					include_only: ["database/migrate", "database/hidden", "../outside"],
				},
			],
		}),
	);
	await writeFile(
		join(root, "skills.json"),
		JSON.stringify({
			inherits: [{ path: ".agents/team.json", exclude: ["database/hidden"] }],
		}),
	);
	const entries = await antigravityCommands(cwd, home);
	expect(entries.map((entry) => entry.name)).toEqual(["run-migration"]);
	expect(entries[0]?.path).toBe(file);
});

test("Antigravity resolves CLI, project, configured, and built-in skills with native precedence", async () => {
	const config = join(home, ".gemini", "config");
	const shared = join(home, "external");
	await mkdir(config, { recursive: true });
	await skill(join(home, "bluepeak", ".agents", "skills"), "project");
	await skill(join(config, "skills"), "dupe");
	await skill(shared, "discard");
	await skill(shared, "picked", "selected");
	const first = await skill(
		join(home, ".gemini", "antigravity-cli", "skills"),
		"dupe",
	);
	await skill(
		join(home, ".gemini", "antigravity-cli", "builtin", "skills"),
		"antigravity_guide",
		"antigravity-guide",
	);
	await writeFile(
		join(config, "skills.json"),
		JSON.stringify({
			entries: [{ path: "~/external", include_only: ["picked"] }],
			exclude: ["dupe"],
		}),
	);
	const entries = await antigravityCommands(cwd, home);
	expect(entries.map((e) => e.name).sort()).toEqual([
		"antigravity-guide",
		"dupe",
		"project",
		"selected",
	]);
	expect(entries.find((e) => e.name === "dupe")?.path).toBe(first);
});

test("deep workspaces inherit repository skills and stop at a nested worktree", async () => {
	const inside = join(cwd, ...Array(16).fill("nested"));
	await mkdir(inside, { recursive: true });
	await skill(join(home, "bluepeak", ".agents", "skills"), "outer");
	expect((await antigravityCommands(inside, home)).map((s) => s.name)).toEqual([
		"outer",
	]);

	// Linked worktrees have a .git file instead of a .git directory.
	await writeFile(join(cwd, ".git"), "gitdir: ../metadata");
	await skill(join(cwd, ".agents", "skills"), "inner");
	expect((await antigravityCommands(inside, home)).map((s) => s.name)).toEqual([
		"inner",
	]);
});

test("native slash requests target the exact skill, verified user and session; terminal controls stay local", async () => {
	const file = await skill(
		join(home, "bluepeak", ".agents", "skills"),
		"my-skill",
	);
	const sessionId = "0000aaaa-1111-4222-8333-444455556666";
	await skill(
		join(home, ".gemini", "antigravity-cli", "builtin", "skills"),
		"plugin",
	);
	const target = agentRecord({
		id: `antigravity:${sessionId}`,
		harness: "antigravity",
		sessionId,
		cwd,
		registered: true,
		reach: "pull",
	});
	const user = {
		kind: "human",
		login: "eric",
		node: "phone",
		verified: true,
	} as const;
	const calls: unknown[] = [];
	let knownHook = false;
	const controls = new Controls({
		lookup: () => target,
		hasAntigravityHook: (agent) => knownHook && agent.id === target.id,
		sessions: { extensionFor: () => undefined },
		catalog: { home: () => home, version: async () => "1.5.16" },
		invokeSkill: async (agent, prompt, principal) => {
			calls.push([agent.id, prompt, principal]);
			return {
				result: "ok",
				via: "inbox",
				detail: "Queued for the next inbox check.",
			};
		},
	});
	const catalog = await controls.commands(target.id);
	const noInbox = await antigravityControlEntries(
		{ ...target, registered: false, model: "recorded-model" },
		catalog.commands,
		false,
	);
	expect(noInbox.find((e) => e.name === "my-skill")?.terminalOnly).toBe(true);
	expect(noInbox.find((e) => e.name === "model")).toMatchObject({
		description: "Last recorded model: recorded-model",
	});
	expect(noInbox.find((e) => e.name === "model")?.terminalOnly).toBeUndefined();
	expect(noInbox.find((e) => e.name === "effort")?.terminalOnly).toBe(true);
	expect(
		await controls.run({ ...target, model: "recorded-model" }, "/model", user),
	).toMatchObject({
		result: "ok",
		detail: "Last recorded model: recorded-model",
	});
	expect(await controls.run(target, "/model other", user)).toMatchObject({
		result: "unsupported",
	});
	expect(await controls.run(target, "/effort high", user)).toMatchObject({
		result: "unsupported",
	});
	expect(catalog.commands.find((c) => c.name === "plugin")?.terminalOnly).toBe(
		true,
	);
	expect(catalog.commands.find((c) => c.name === "skill:plugin")?.skill).toBe(
		true,
	);
	expect(
		(
			await controls.run(
				{ ...target, id: "antigravity:pid:42", sessionId: "pid:42" },
				"/my-skill",
				user,
			)
		).result,
	).toBe("unsupported");
	expect(catalog.runnable).toBe(true);
	expect(
		catalog.commands.find((e) => e.name === "my-skill"),
	).not.toHaveProperty("path");
	expect(catalog.commands.find((e) => e.name === "compact")?.terminalOnly).toBe(
		true,
	);
	expect(await controls.run(target, "/skills my", user)).toMatchObject({
		result: "ok",
		detail: expect.stringContaining("/my-skill"),
	});
	expect(await controls.run(target, "/help compact", user)).toMatchObject({
		result: "ok",
		detail: expect.stringContaining("terminal only"),
	});
	expect((await controls.run(target, "/compact please", user)).result).toBe(
		"unsupported",
	);
	expect((await controls.run(target, "/my-skill without auth")).result).toBe(
		"unsupported",
	);
	expect(
		(
			await controls.run(
				{ ...target, registered: false },
				"/my-skill missing inbox",
				user,
			)
		).result,
	).toBe("unsupported");
	expect(
		(await controls.run(target, "/my-skill verify the log", user)).via,
	).toBe("inbox");
	expect(calls).toEqual([
		[target.id, expect.stringContaining(JSON.stringify(file)), user],
	]);
	expect((calls[0] as string[])[1]).toContain("verify the log");
	// A verified invocation hook is an exact-session inbox even without MCP.
	target.registered = false;
	knownHook = true;
	expect(
		(await controls.commands(target.id)).commands.find(
			(entry) => entry.name === "my-skill",
		)?.terminalOnly,
	).toBeUndefined();
	expect(
		(await controls.run(target, "/my-skill hook inbox", user)).result,
	).toBe("ok");
	expect(calls).toHaveLength(2);
	knownHook = false;
	expect(
		(await controls.commands(target.id)).commands.find(
			(entry) => entry.name === "my-skill",
		)?.terminalOnly,
	).toBe(true);
	expect(await controls.run(target, "/my-skill no proof", user)).toMatchObject({
		result: "unsupported",
	});
	expect(calls).toHaveLength(2);
	target.registered = true;
	expect(
		catalog.commands.find((c) => c.name === "usage")?.terminalOnly,
	).toBeUndefined();
	const binDir = join(home, "bin");
	await mkdir(binDir, { recursive: true });
	await writeFile(
		join(binDir, "agy"),
		`#!/bin/sh
if [ "$1" = "plugin" ]; then
  echo '[]'
  exit 0
fi
echo '${JSON.stringify({
			command: {
				name: "usage",
				data: {
					groups: [
						{
							name: "Gemini Models",
							buckets: [{ name: "5-hour", remaining_fraction: 0.72 }],
						},
					],
				},
			},
		})}'
`,
		{ mode: 0o755 },
	);
	expect(await controls.run(target, "/usage", user)).toMatchObject({
		result: "ok",
		detail: "Gemini Models — 5-hour: 72% remaining",
	});
	await rm(file);
	expect((await controls.run(target, "/my-skill", user)).result).toBe(
		"unsupported",
	);
	expect(calls).toHaveLength(2);
}, 15_000);
