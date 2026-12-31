import { afterAll, describe, expect, test } from "bun:test";
import { spawn } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
	COMMANDS,
	GROUPS,
	helpRequested,
	parseErrorText,
	shortHelp,
	topHelp,
} from "../src/cli/usage.ts";
import { childEnv } from "./helpers.ts";

const cli = join(import.meta.dir, "..", "src", "cli.ts");
const home = mkdtempSync(join(tmpdir(), "pulsar-help-"));
for (const dir of [".cursor", ".copilot"]) mkdirSync(join(home, dir));
afterAll(() => rmSync(home, { recursive: true, force: true }));

// A fake home and a port that is not the default: no command here can reach
// the real daemon or the real agent configs.
const env = childEnv({
	HOME: home,
	PULSAR_HOME: join(home, ".pulsar-state"),
	PULSAR_INSTALL_ROOT: join(home, ".pulsar-install"),
	PULSAR_HTTP_PORT: "47391",
	PULSAR_NO_MESH: "1",
	PULSAR_NO_SCAN: "1",
	PULSAR_NO_ANIMATION: "1",
});

function run(args: string[]) {
	const child = spawn(process.execPath, [cli, ...args], {
		env,
		stdio: ["ignore", "pipe", "pipe"],
		timeout: 20_000,
	});
	let out = "";
	let err = "";
	child.stdout.on("data", (c) => {
		out += c;
	});
	child.stderr.on("data", (c) => {
		err += c;
	});
	return new Promise<{ code: number | null; out: string; err: string }>(
		(resolve, reject) => {
			// The spawn timeout ends the process, but "close" did not always follow.
			const stuck = setTimeout(
				() =>
					reject(
						new Error(
							`pulsar ${args.join(" ")} did not close: pid ${child.pid}, exit ${child.exitCode}, signal ${child.signalCode}, output ${out.length}, errors ${JSON.stringify(err)}`,
						),
					),
				30_000,
			);
			child.on("close", (code) => {
				clearTimeout(stuck);
				resolve({ code, out, err });
			});
		},
	);
}

const tooLong = (text: string) =>
	text.split("\n").filter((line) => line.length > 80);

describe("CLI help", () => {
	test("the top-level help has groups, the default sequence first, and 80 columns", () => {
		const help = topHelp("1.2.3");
		expect(tooLong(help)).toEqual([]);
		const lines = help.split("\n");
		expect(lines[2]).toBe("Default sequence:");
		expect(lines[3]).toMatch(/^ {2}pulsar ls +find agents$/);
		const heads = lines.filter((l) => /^[A-Z][a-z]+:$/.test(l));
		expect(heads).toEqual(GROUPS.map((g) => `${g}:`));
		for (const c of COMMANDS.filter((x) => !x.hidden))
			expect(help).toContain(`  pulsar ${c.synopsis} `);

		const short = shortHelp("1.2.3");
		expect(tooLong(short)).toEqual([]);
		expect(short.split("\n").length).toBeLessThan(15);
		expect(short).toContain("Run pulsar --help for all commands.");
		expect(short).not.toContain("Admin:");
	});

	test("each usage text fits 80 columns and names its command", () => {
		for (const c of COMMANDS) {
			expect(tooLong(c.usage)).toEqual([]);
			expect(c.usage.startsWith(`usage: pulsar ${c.name}`)).toBe(true);
		}
	});

	test("helpRequested finds the flag and leaves message text and internal commands alone", () => {
		expect([
			helpRequested("send", ["--help"]),
			helpRequested("send", ["agent:a", "hello", "-h"]),
			helpRequested("list", ["-h"]),
			helpRequested("send", ["agent:a", "--", "--help"]),
			helpRequested("send", ["--actor-ticket", "t", "--help"]),
			helpRequested("reply", ["--help"]),
			helpRequested("reply", ["m_1", "use", "--help"]),
			helpRequested("hook", ["--help"]),
			helpRequested("agent-send", ["t", "id", "--help"]),
			helpRequested("setup", ["--help"]),
		]).toEqual([
			true,
			true,
			true,
			false,
			false,
			true,
			false,
			false,
			false,
			false,
		]);
	});

	test("parseErrorText keeps only the first sentence of a parseArgs error", () => {
		expect(
			parseErrorText({
				code: "ERR_PARSE_ARGS_UNKNOWN_OPTION",
				message:
					"Unknown option '--x'. To specify a positional argument starting with a '-', place it at the end of the command after '--', as in '-- \"--x\"",
			}),
		).toBe("Unknown option '--x'");
		expect(parseErrorText(new Error("daemon did not answer"))).toBeNull();
	});

	test("each command prints its usage for --help and -h, with exit code 0", async () => {
		const jobs = COMMANDS.flatMap((c) =>
			["--help", "-h"].map((flag) => ({ name: c.name, flag })),
		);
		const runs: ({ name: string; flag: string } & Awaited<
			ReturnType<typeof run>
		>)[] = [];
		await Promise.all(
			Array.from({ length: 6 }, async () => {
				for (let job = jobs.shift(); job; job = jobs.shift())
					runs.push({ ...job, ...(await run([job.name, job.flag])) });
			}),
		);
		expect(runs.length).toBe(COMMANDS.length * 2);
		for (const r of runs) {
			const where = `pulsar ${r.name} ${r.flag}`;
			expect([where, r.code, r.err]).toEqual([where, 0, ""]);
			expect(r.out.toLowerCase()).toContain(`usage: pulsar ${r.name}`);
			expect([where, tooLong(r.out)]).toEqual([where, []]);
		}
	}, 120_000);

	test("no arguments, help <command> and wrong input", async () => {
		const [bare, helpLane, unknownOption, unknownSub, unknownCommand] =
			await Promise.all([
				run([]),
				run(["help", "lane"]),
				run(["send", "--bogus"]),
				run(["setup", "--bogus"]),
				run(["nope"]),
			]);
		expect([bare.code, bare.out.trimEnd()]).toEqual([
			0,
			shortHelp(bare.out.split(" ")[1] ?? ""),
		]);
		expect(helpLane.out).toContain("usage: pulsar lane <command>");
		expect(helpLane.out).toContain("claim <slug>");

		expect(unknownOption.code).toBe(1);
		expect(unknownOption.err.split("\n").slice(0, 2)).toEqual([
			"pulsar: Unknown option '--bogus'",
			"usage: pulsar send <to> <message...> [options]",
		]);
		expect(unknownOption.err).not.toContain("positional");
		expect([unknownSub.code, unknownSub.err.split("\n")[0]]).toEqual([
			1,
			"pulsar: Unknown option '--bogus'",
		]);
		expect(unknownSub.err).toContain("pulsar setup --help");
		expect([unknownCommand.code, unknownCommand.err.trim()]).toEqual([
			1,
			'pulsar: unknown command "nope". Run pulsar --help.',
		]);
	}, 60_000);

	test("setup --dry-run prints one line per agent; -v adds each file", async () => {
		const args = ["setup", "--dry-run", "--yes", "--client", "cursor,copilot"];
		const [brief, verbose] = await Promise.all([
			run(args),
			run([...args, "-v"]),
		]);
		expect([brief.code, verbose.code]).toEqual([0, 0]);
		const cursorLines = (out: string) =>
			out.split("\n").filter((l) => l.includes("[cursor]"));
		expect(cursorLines(brief.out).length).toBe(1);
		expect(cursorLines(brief.out)[0]).toContain("MCP server");
		expect(brief.out).not.toMatch(/^ {2}- /m);
		expect(brief.out).toContain(
			"--dry-run: nothing changed. Add -v to list each file and command.",
		);
		expect(cursorLines(verbose.out).length).toBe(2);
		expect(verbose.out).toMatch(/^ {2}- \[cursor\] set mcpServers\.pulsar/m);
		expect(verbose.out.trimEnd().endsWith("--dry-run: nothing changed.")).toBe(
			true,
		);
	}, 60_000);
});
