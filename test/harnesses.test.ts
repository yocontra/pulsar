import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { IDENTS } from "../src/harnesses/ident.ts";
import {
	CLIENTS,
	DRIVERS,
	driverFor,
	driverForProcess,
	harnessIds,
	PSEUDO_HARNESSES,
} from "../src/harnesses/index.ts";
import { loadJsonc } from "../src/setup/jsonc.ts";
import type { Action, SetupContext } from "../src/setup-kit/actions.ts";
import type { Agent } from "../src/types.ts";

let realHome: string | undefined;
let fakeHome: string;
beforeAll(async () => {
	realHome = process.env.HOME;
	fakeHome = mkdtempSync(join(tmpdir(), "pulsar-contract-home-"));
	process.env.HOME = fakeHome;
	await loadJsonc();
});
afterAll(() => {
	if (realHome === undefined) delete process.env.HOME;
	else process.env.HOME = realHome;
	rmSync(fakeHome, { recursive: true, force: true });
});

const UNRELATED = ["node server.js", "/bin/zsh -l", "vim notes.txt"];
const ctx = (over: Partial<SetupContext> = {}): SetupContext => ({
	node: "/fake/bin/node",
	installDir: "/fake/pulsar/current",
	cli: "/fake/pulsar/current/dist/cli.js",
	skillsRoot: "/fake/pulsar/current/skills",
	skills: ["pulsar"],
	mcp: true,
	skillsDir: null,
	...over,
});
const agentOf = (harness: string): Agent => ({
	id: `${harness}:s1`,
	name: `${harness}@x`,
	harness,
	sessionId: "s1",
	pid: 4242,
	cwd: "/tmp",
	project: null,
	branch: null,
	tags: [],
	status: "idle",
	model: null,
	activity: null,
	inbound: "accept",
	registered: false,
	reach: "pull",
	lastSeen: 0,
	createdAt: 0,
	meta: { socket: "/tmp/none.sock" },
});

function expectWellFormed(action: Action, id: string) {
	expect(action.client).toBe(id);
	expect(action.describe.length).toBeGreaterThan(0);
	expect(typeof action.apply).toBe("function");
	expect(JSON.parse(JSON.stringify(action.undo))).toEqual(action.undo);
}

describe("harness contracts", () => {
	test("registry ids, driverFor, driverForProcess, CLIENTS, and IDENTS parity", () => {
		const ids = DRIVERS.map((d) => d.id);
		expect(new Set(ids).size).toBe(ids.length);
		for (const d of DRIVERS) {
			expect(d.id).toMatch(/^[a-z][a-z0-9-]*$/);
			expect(PSEUDO_HARNESSES as readonly string[]).not.toContain(d.id);
			expect(driverFor(d.id)).toBe(d);
		}
		expect(harnessIds()).toEqual([...ids, ...PSEUDO_HARNESSES]);
		for (const bad of ["cli", "unknown"]) expect(driverFor(bad)).toBeNull();
		for (const args of UNRELATED) expect(driverForProcess(args)).toBeNull();
		expect(CLIENTS.map((c) => c.id)).toEqual(
			DRIVERS.filter((d) => d.setup).map((d) => d.id),
		);
		expect(IDENTS.map((i) => i.id)).toEqual(ids);
		for (const [n, ident] of IDENTS.entries()) {
			const driver = DRIVERS[n]!;
			for (const k of [
				"label",
				"matchProcess",
				"identify",
				"lateSession",
				"toolSessions",
				"extension",
			] as const)
				expect(driver[k]).toBe(ident[k] as never);
		}
	});

	test("a command that only names a pi or omp folder is not that harness", () => {
		const lib = "/usr/lib/node_modules";
		const cases: Array<[string, string | undefined]> = [
			['/bin/zsh -lc "cd /Users/me/omp && pulsar send x y; true"', undefined],
			["zsh -lc cd ~/code/pi-coding-agent && pulsar inbox; true", undefined],
			["vim /Users/me/omp", undefined],
			["omp --resume", "omp"],
			["/usr/bin/omp acp", "omp"],
			[`node ${lib}/@oh-my-pi/pi-coding-agent/dist/cli.js`, "omp"],
			["bun /Users/me/.bun/bin/omp --model x", "omp"],
			["pi --extension /x/omp", "pi"],
			["node /opt/homebrew/bin/pi", "pi"],
			["/bin/sh /opt/homebrew/bin/pi", "pi"],
			[
				`node --no-warnings --import tsx ${lib}/@mariozechner/pi-coding-agent/dist/cli.js`,
				"pi",
			],
			[
				'"C:\\Program Files\\nodejs\\node.exe" "C:\\n\\@oh-my-pi\\pi-coding-agent\\dist\\cli.js"',
				"omp",
			],
		];
		expect(cases.map(([args]) => [args, driverForProcess(args)?.id])).toEqual(
			cases,
		);
	});

	test.each(DRIVERS.map((d) => [d.id, d] as const))(
		"driver %s contract invariants",
		(id, d) => {
			expect(d.label.trim().length).toBeGreaterThan(0);
			for (const args of UNRELATED) expect(d.matchProcess(args)).toBe(false);
			if (d.push) {
				for (const other of [
					...DRIVERS.filter((o) => o.id !== id).map((o) => o.id),
					...PSEUDO_HARNESSES,
				])
					expect(d.push.canPush(agentOf(other))).toBe(false);
			}
			if (d.scan) expect(d.scan.intervalMs).toBeGreaterThan(0);
			if (d.toolSessions)
				for (const bad of [undefined, { other: "x" }])
					expect(d.toolSessions.sessionId(bad)).toBeNull();
			if (d.extension) expect(d.extension.idleEvents.length).toBeGreaterThan(0);
			if (d.setup) {
				for (const c of [
					ctx(),
					ctx({ mcp: false }),
					ctx({ skillsDir: "/fake/skills" }),
					ctx({ mcp: false, skillsDir: "/fake/skills" }),
				])
					for (const a of d.setup.plan(c)) expectWellFormed(a, id);
				expect(d.setup.plan(ctx()).length).toBeGreaterThan(0);
			}
		},
	);
});
