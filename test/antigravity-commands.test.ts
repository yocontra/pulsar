import { afterEach, beforeEach, expect, test } from "bun:test";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { delimiter, join } from "node:path";
import { antigravityCommands } from "../src/harnesses/antigravity-commands.ts";
import { antigravityControlEntries } from "../src/service/antigravity-controls.ts";
import { Controls } from "../src/service/controls.ts";
import { agentRecord } from "./subagent-fixtures.ts";

let home: string, cwd: string, origPath: string | undefined;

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
		`#!/bin/sh\nif [ "$1" = "plugin" ]; then echo '[]'; exit 0; fi\nexit 0\n`,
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

test("manifest inherits/exclude, precedence, deep worktree stop & native slash controls", async () => {
	const agentsRoot = join(home, "bluepeak", ".agents"),
		folder = join(agentsRoot, "skills");
	const migFile = await skill(folder, "database/migrate", "run-migration");
	await skill(folder, "database/hidden");
	await skill(agentsRoot, "outside");
	await writeFile(
		join(agentsRoot, "team.json"),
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
		join(agentsRoot, "skills.json"),
		JSON.stringify({
			inherits: [{ path: ".agents/team.json", exclude: ["database/hidden"] }],
		}),
	);
	const manifest = await antigravityCommands(cwd, home);
	expect([manifest.map((e) => e.name), manifest[0]?.path]).toEqual([
		["run-migration"],
		migFile,
	]);

	const inside = join(cwd, ...Array(16).fill("nested"));
	await mkdir(inside, { recursive: true });
	await skill(folder, "outer");
	await rm(join(agentsRoot, "skills.json"));
	expect(
		(await antigravityCommands(inside, home)).map((s) => s.name),
	).toContain("outer");
	await writeFile(join(cwd, ".git"), "gitdir: ../metadata");
	await skill(join(cwd, ".agents", "skills"), "inner");
	expect((await antigravityCommands(inside, home)).map((s) => s.name)).toEqual([
		"inner",
	]);
	await rm(join(cwd, ".git"));
	await rm(join(cwd, ".agents"), { recursive: true, force: true });

	const config = join(home, ".gemini", "config"),
		shared = join(home, "external");
	await mkdir(config, { recursive: true });
	await skill(folder, "project");
	await skill(join(config, "skills"), "dupe");
	await skill(shared, "picked", "selected");
	const cliDupe = await skill(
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
	const prec = await antigravityCommands(cwd, home);
	expect([
		prec.map((e) => e.name).sort(),
		prec.find((e) => e.name === "dupe")?.path,
	]).toEqual([
		["antigravity-guide", "dupe", "outer", "project", "selected"],
		cliDupe,
	]);
}, 15_000);

test("native slash invocation targets exact skill, verified user, session/hook inbox & /usage", async () => {
	const file = await skill(
			join(home, "bluepeak", ".agents", "skills"),
			"my-skill",
		),
		sessionId = "0000aaaa-1111-4222-8333-444455556666";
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
		}),
		user = {
			kind: "human",
			login: "eric",
			node: "phone",
			verified: true,
		} as const,
		calls: unknown[] = [];
	let knownHook = false;
	const controls = new Controls({
		lookup: () => target,
		hasAntigravityHook: (agent) => knownHook && agent.id === target.id,
		sessions: { extensionFor: () => undefined },
		catalog: { home: () => home, version: async () => "1.5.16" },
		invokeSkill: async (agent, prompt, principal) => {
			calls.push([agent.id, prompt, principal]);
			return { result: "ok", via: "inbox", detail: "Queued." };
		},
	});
	const run = (
		line: string,
		ag = target,
		who: typeof user | undefined = user,
	) => controls.run(ag, line, who);

	const catalog = await controls.commands(target.id),
		noInbox = await antigravityControlEntries(
			{ ...target, registered: false, model: "recorded-model" },
			catalog.commands,
			false,
		);
	const modelEntry = noInbox.find((e) => e.name === "model");
	expect([
		noInbox.find((e) => e.name === "my-skill")?.terminalOnly,
		modelEntry?.description,
		modelEntry?.terminalOnly,
		noInbox.find((e) => e.name === "effort")?.terminalOnly,
	]).toEqual([true, "Last recorded model: recorded-model", undefined, true]);
	expect(
		await run("/model", { ...target, model: "recorded-model" }),
	).toMatchObject({
		result: "ok",
		detail: "Last recorded model: recorded-model",
	});
	expect([
		catalog.commands.find((c) => c.name === "plugin")?.terminalOnly,
		catalog.commands.find((c) => c.name === "skill:plugin")?.skill,
		catalog.runnable,
		catalog.commands.find((c) => c.name === "compact")?.terminalOnly,
	]).toEqual([true, true, true, true]);
	expect(
		catalog.commands.find((e) => e.name === "my-skill"),
	).not.toHaveProperty("path");
	expect([await run("/skills my"), await run("/help compact")]).toMatchObject([
		{ result: "ok", detail: expect.stringContaining("/my-skill") },
		{ result: "ok", detail: expect.stringContaining("terminal only") },
	]);
	for (const r of [
		await run("/model other"),
		await run("/effort high"),
		await run("/my-skill", {
			...target,
			id: "antigravity:pid:42",
			sessionId: "pid:42",
		}),
		await run("/compact please"),
		await controls.run(target, "/my-skill without auth"),
		await run("/my-skill missing inbox", { ...target, registered: false }),
	])
		expect(r.result).toBe("unsupported");

	expect((await run("/my-skill verify the log")).via).toBe("inbox");
	expect(calls[0]).toEqual([
		target.id,
		expect.stringContaining(JSON.stringify(file)),
		user,
	]);

	target.registered = false;
	knownHook = true;
	expect([
		(await controls.commands(target.id)).commands.find(
			(e) => e.name === "my-skill",
		)?.terminalOnly,
		(await run("/my-skill hook inbox")).result,
		calls.length,
	]).toEqual([undefined, "ok", 2]);
	knownHook = false;
	expect([
		(await controls.commands(target.id)).commands.find(
			(e) => e.name === "my-skill",
		)?.terminalOnly,
		(await run("/my-skill no proof")).result,
	]).toEqual([true, "unsupported"]);

	target.registered = true;
	await writeFile(
		join(home, "bin", "agy"),
		`#!/bin/sh\nif [ "$1" = "plugin" ]; then echo '[]'; exit 0; fi\necho '${JSON.stringify({ command: { name: "usage", data: { groups: [{ name: "Gemini Models", buckets: [{ name: "5-hour", remaining_fraction: 0.72 }] }] } } })}'\n`,
		{ mode: 0o755 },
	);
	expect(await run("/usage")).toMatchObject({
		result: "ok",
		detail: "Gemini Models — 5-hour: 72% remaining",
	});
	await rm(file);
	expect([(await run("/my-skill")).result, calls.length]).toEqual([
		"unsupported",
		2,
	]);
}, 15_000);
