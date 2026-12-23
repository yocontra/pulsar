import { describe, expect, test } from "bun:test";
import type { DiagCheck } from "../src/api/types.ts";
import {
	attention,
	fixParts,
	hasProblem,
	health,
	healthyOpen,
	type MachineRow,
	machineGroups,
	olderText,
	passed,
	pickMachines,
	plainCheck,
	rowProblem,
	spans,
	upgradeText,
} from "../src/features/diagnostics/model.ts";

const c = (level: DiagCheck["level"], text: string): DiagCheck => ({
	group: "mesh",
	level,
	text,
	fix: null,
});

describe("diagnostics model", () => {
	test("attention, passed, and fixParts command extraction", () => {
		const checks = [
			c("ok", "a"),
			c("note", "b"),
			c("bad", "c"),
			c("note", "d"),
			c("bad", "e"),
			c("ok", "f"),
		];
		expect(attention(checks).map((x) => x.text)).toEqual(["c", "e", "b", "d"]);
		expect(passed(checks).map((x) => x.text)).toEqual(["a", "f"]);
		expect(checks.map((x) => x.text).join("")).toBe("abcdef");

		expect(fixParts("run `pulsar mesh on` again")).toEqual([
			{ code: false, command: false, text: "run " },
			{ code: true, command: true, text: "pulsar mesh on" },
			{ code: false, command: false, text: " again" },
		]);
		const cmds = (f: string) =>
			fixParts(f)
				.filter((p) => p.command)
				.map((p) => p.text);
		expect(cmds("re-run `pulsar setup`")).toEqual(["pulsar setup"]);
		expect(cmds("run `npx pulsar@latest setup`")).toEqual([
			"npx pulsar@latest setup",
		]);
		expect(cmds("let it in with `pulsar mesh allow mbp-a`")).toEqual([
			"pulsar mesh allow mbp-a",
		]);
		expect(cmds("e.g. `headscale nodes register`")).toEqual([
			"headscale nodes register",
		]);
		expect(
			cmds("Start it, e.g. `tmux new -d -s pulsar 'pulsar daemon --service'`"),
		).toEqual(["tmux new -d -s pulsar 'pulsar daemon --service'"]);
		for (const f of [
			"configures no agents (only the `pulsar`)",
			"pass `--client none`",
			"each report is a `client load error` line",
		])
			expect(fixParts(f).some((p) => p.command)).toBe(false);
		expect(fixParts("restart the machine")).toEqual([
			{ code: false, command: false, text: "restart the machine" },
		]);
	});

	test("check lines read as sentences and paths are code", () => {
		expect(plainCheck("pi: found")).toBe("Pi: found.");
		expect(plainCheck("background service not installed")).toBe(
			"Background service not installed.",
		);
		expect(plainCheck("HTTPS certificates are off.")).toBe(
			"HTTPS certificates are off.",
		);
		// A machine name or a path is not a word to capitalize.
		expect(plainCheck("mbp-a did not answer")).toBe("mbp-a did not answer.");
		expect(plainCheck("~/x/y is missing")).toBe("~/x/y is missing.");

		expect(
			spans(
				"background service not loaded (~/Library/LaunchAgents/dev.pulsar.daemon.plist)",
			),
		).toEqual([
			{ code: false, text: "background service not loaded (" },
			{ code: true, text: "~/Library/LaunchAgents/dev.pulsar.daemon.plist" },
			{ code: false, text: ")" },
		]);
		expect(spans("node binary /usr/local/bin/node is missing")).toEqual([
			{ code: false, text: "node binary " },
			{ code: true, text: "/usr/local/bin/node" },
			{ code: false, text: " is missing" },
		]);
		// The full stop of the sentence is not part of the path.
		expect(spans(plainCheck("config at ~/a/b.json"))).toEqual([
			{ code: false, text: "Config at " },
			{ code: true, text: "~/a/b.json" },
			{ code: false, text: "." },
		]);
		for (const plain of ["see https://x.dev/a/b now", "1/2 done", "a/b/c"])
			expect(spans(plain)).toEqual([{ code: false, text: plain }]);
	});

	test("upgrade sentence and the problems filter", () => {
		expect(upgradeText({ name: "mbp-a", version: "2.0.3" }, "2.1.0")).toBe(
			"Upgrade Pulsar on mbp-a. It runs 2.0.3; the newest is 2.1.0.",
		);
		expect(upgradeText({ name: "desk", version: null }, "2.1.0")).toBe(
			"Upgrade Pulsar on desk. The newest is 2.1.0.",
		);
		const row = (over: Partial<MachineRow>) =>
			({ checking: false, report: null, ...over }) as MachineRow;
		const report = (...levels: DiagCheck["level"][]) =>
			({ checks: levels.map((l) => c(l, "x")) }) as MachineRow["report"];
		expect(hasProblem(row({ report: report("ok", "bad") }))).toBe(true);
		expect(hasProblem(row({ report: report("ok", "note") }))).toBe(false);
		// No report is a problem; a machine still being checked is not yet.
		expect(hasProblem(row({}))).toBe(true);
		expect(hasProblem(row({ checking: true }))).toBe(false);
	});

	const row = (name: string, over: Partial<MachineRow> = {}) =>
		({
			machineId: `id-${name}`,
			name,
			self: false,
			checking: false,
			report: null,
			error: null,
			upgrade: null,
			...over,
		}) as MachineRow;
	const report = (...levels: DiagCheck["level"][]) =>
		({
			checks: levels.map((l, i) => c(l, `${l} ${i}`)),
		}) as MachineRow["report"];
	const fleet = () => [
		row("web-10", { report: report("ok") }),
		row("web-2", { report: report("ok", "ok") }),
		row("db-1", { report: report("ok", "bad") }),
		row("db-2", { report: report("bad", "note", "bad") }),
		row("cache", { report: report("note") }),
		row("laptop", { error: "asleep 14m" }),
		row("new", { checking: true }),
		row("old", { report: report("ok"), upgrade: "Upgrade Pulsar on old." }),
		row("here", { report: report("ok"), self: true }),
	];

	test("machines are grouped by state, problems first, with counts", () => {
		const groups = machineGroups(fleet());
		expect(groups.map((g) => [g.id, g.label, g.machines.length])).toEqual([
			["problems", "Problems", 2],
			["notes", "Notes", 2],
			["unknown", "No report", 1],
			["checking", "Checking", 1],
			["ok", "Healthy", 3],
		]);
		const names = (id: string) =>
			groups.find((g) => g.id === id)?.machines.map((m) => m.name);
		// Most problems first.
		expect(names("problems")).toEqual(["db-2", "db-1"]);
		// An older Pulsar is a note, so the machine is not hidden as healthy.
		expect(names("notes")).toEqual(["cache", "old"]);
		expect(health(fleet()[7]!)).toEqual({
			tone: "notes",
			label: "Older Pulsar",
		});
		// This machine first, then names in number order.
		expect(names("ok")).toEqual(["here", "web-2", "web-10"]);
		// A group with no machine is left out.
		expect(
			machineGroups([row("a", { report: report("ok") })]).map((g) => g.id),
		).toEqual(["ok"]);
		expect(machineGroups([])).toEqual([]);
		// 200 machines: the one problem is the first row of the first group.
		const many = Array.from({ length: 200 }, (_, i) =>
			row(`m-${i}`, { report: report(i === 137 ? "bad" : "ok") }),
		);
		const big = machineGroups(many);
		expect(big[0]?.machines.map((m) => m.name)).toEqual(["m-137"]);
		expect(big[1]?.machines.length).toBe(199);
	});

	test("the filter: problems only, older Pulsar, and the machine name", () => {
		const all = fleet();
		const pick = (f: Partial<Parameters<typeof pickMachines>[1]>) =>
			pickMachines(all, { shown: "all", older: false, term: "", ...f }).map(
				(m) => m.name,
			);
		expect(pick({}).length).toBe(all.length);
		// The count of "Problems only" is Problems plus No report.
		expect(pick({ shown: "problems" })).toEqual(["db-1", "db-2", "laptop"]);
		expect(pick({ older: true })).toEqual(["old"]);
		expect(pick({ term: " DB " })).toEqual(["db-1", "db-2"]);
		expect(pick({ term: "web", shown: "problems" })).toEqual([]);
		expect(pick({ term: "zzz" })).toEqual([]);
	});

	test("healthy machines start closed unless nothing else is listed", () => {
		const mixed = machineGroups(fleet());
		const calm = machineGroups([row("a", { report: report("ok") })]);
		expect(healthyOpen(null, mixed, false)).toBe(false);
		// A search must show its matches.
		expect(healthyOpen(null, mixed, true)).toBe(true);
		expect(healthyOpen(null, calm, false)).toBe(true);
		// The user's choice wins.
		expect(healthyOpen(false, calm, true)).toBe(false);
		expect(healthyOpen(true, mixed, false)).toBe(true);
	});

	test("the older-Pulsar line stays one sentence for any fleet", () => {
		expect(olderText(0, "2.1.0")).toBeNull();
		expect(olderText(1, "2.1.0")).toBe(
			"1 machine runs an older Pulsar (newest 2.1.0).",
		);
		expect(olderText(200, null)).toBe("200 machines run an older Pulsar.");
	});

	test("the row of a machine says what is wrong with it", () => {
		// The daemon sends the sentence; the row shows it as it comes.
		expect(rowProblem(row("a", { report: report("note", "bad") }))).toBe(
			"bad 1",
		);
		expect(rowProblem(row("a", { error: "asleep 14m" }))).toBe("Asleep 14m.");
		expect(rowProblem(row("a", { report: report("ok", "note") }))).toBeNull();
		expect(rowProblem(row("a", { checking: true, error: "x" }))).toBeNull();
	});
});
