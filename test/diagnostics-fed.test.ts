import {
	afterAll,
	beforeAll,
	describe,
	expect,
	setDefaultTimeout,
	test,
} from "bun:test";
import type {
	DiagnosticsReport,
	MachineDiagnostics,
} from "../src/http/wire.ts";
import { VERSION } from "../src/version.ts";
import { createFedHarness, type FedNode } from "./fed-harness.ts";
import { until } from "./helpers.ts";

setDefaultTimeout(20_000);

let clock = 1_000_000;
const {
	tailnet,
	startNode: startFed,
	stopAll,
	discoverAll,
	api,
} = createFedHarness("diag-fed");

interface Node extends FedNode {
	runs: number;
	fail: string | null;
}

const doctorJson = (name: string) =>
	JSON.stringify({
		version: VERSION,
		checks: [
			{ group: "daemon", level: "ok", text: `daemon on ${name}`, fix: null },
			{
				group: "mesh",
				level: "bad",
				text: `background service file /Users/${name}/Library/LaunchAgents/p.plist is missing (token=tok-${name}-secret)`,
				fix: "run `pulsar mesh on`",
			},
		],
		facts: {
			tailscale: {
				state: "running",
				version: "1.104.7",
				dnsName: `${name}.example.ts.net`,
				magicDns: true,
			},
			certDays: 60,
			harnesses: [
				{
					id: "claude",
					label: "Claude Code",
					version: "2.1.0",
					configured: true,
				},
			],
		},
	});

async function startNode(name: string): Promise<Node> {
	const state = { runs: 0, fail: null as string | null };
	const n = await startFed(name, {
		service: () => ({
			usage: { roots: () => ({}) as never, scan: false },
			diagnostics: {
				home: `/Users/${name}`,
				now: () => clock,
				doctor: async () => {
					state.runs++;
					return state.fail
						? { stdout: "", error: state.fail }
						: { stdout: `${doctorJson(name)}\n`, error: null };
				},
			},
		}),
	});
	return Object.defineProperties(n, {
		runs: { get: () => state.runs },
		fail: {
			get: () => state.fail,
			set: (v: string | null) => {
				state.fail = v;
			},
		},
	}) as Node;
}

let home: Node;
let viewer: Node;

beforeAll(async () => {
	tailnet.add("phone");
	home = await startNode("home");
	viewer = await startNode("viewer");
	await discoverAll();
	await until(
		() =>
			viewer.fed
				.machines()
				.some((m) => m.name === "home" && m.link === "tailnet"),
		5000,
	);
});

afterAll(stopAll);

describe("diagnostics across the pool", () => {
	test("GET /diagnostics lists machines without running doctor; GET /diagnostics/:machine runs, redacts & names", async () => {
		const before = [home.runs, viewer.runs];
		const list = await api<DiagnosticsReport>("viewer", "/diagnostics");
		expect(list.status).toBe(200);
		expect(
			list.body.machines.map((m) => [
				m.name,
				m.self,
				m.pending,
				m.report,
				m.error,
			]),
		).toEqual([
			["viewer", true, true, null, null],
			["home", false, true, null, null],
		]);
		expect(list.body.machines[1]).toMatchObject({
			machineId: home.service.machineId,
			version: VERSION,
		});
		expect(list.body.newest).toBe(VERSION);
		expect([home.runs, viewer.runs]).toEqual(before);

		const r = await api<MachineDiagnostics>(
			"viewer",
			`/diagnostics/${home.service.machineId}`,
		);
		expect(r.status).toBe(200);
		expect(r.body).toMatchObject({
			name: "home",
			self: false,
			pending: false,
			error: null,
			version: VERSION,
			upgrade: null,
		});
		expect(r.body.report!.checks).toEqual([
			{ group: "daemon", level: "ok", text: "daemon on home", fix: null },
			{
				group: "mesh",
				level: "bad",
				text: "background service file ~/Library/LaunchAgents/p.plist is missing (token=[redacted])",
				fix: "run `pulsar mesh on`",
			},
		]);
		expect(r.body.report!.facts.tailscale).toEqual({
			state: "running",
			version: "1.104.7",
			dnsName: "home.example.ts.net",
			magicDns: true,
		});
		expect(r.body.report!.facts.harnesses[0]).toMatchObject({
			id: "claude",
			version: "2.1.0",
		});
		expect(typeof r.body.report!.uptimeS).toBe("number");
		expect(JSON.stringify(r.body)).not.toMatch(/tok-home-secret|\/Users\/home/);

		const mine = await api<MachineDiagnostics>(
			"viewer",
			`/diagnostics/${viewer.service.machineId}`,
		);
		expect(mine.body).toMatchObject({
			name: "viewer",
			self: true,
			error: null,
		});
		expect(mine.body.report!.checks[0]!.text).toBe("daemon on viewer");
		expect(JSON.stringify(mine.body)).not.toContain("/Users/viewer");

		const byName = await api<MachineDiagnostics>("viewer", "/diagnostics/home");
		expect(byName.status).toBe(200);
		expect(byName.body).toMatchObject({
			machineId: home.service.machineId,
			name: "home",
			error: null,
		});
		expect(
			(await api<MachineDiagnostics>("viewer", "/diagnostics/viewer")).body,
		).toMatchObject({ self: true, name: "viewer" });
	});

	test("refresh=1 cache/debounce, unknown machine, failed doctor redaction & bad query", async () => {
		const path = `/diagnostics/${home.service.machineId}`;
		await api<MachineDiagnostics>("viewer", path);
		const before = home.runs;
		await api<MachineDiagnostics>("viewer", path);
		await api<MachineDiagnostics>("viewer", `${path}?refresh=1`);
		expect(home.runs).toBe(before);
		clock += 4000;
		expect(
			(await api<MachineDiagnostics>("viewer", `${path}?refresh=1`)).status,
		).toBe(200);
		expect(home.runs).toBe(before + 1);

		expect((await api("viewer", "/diagnostics/no-such-machine")).status).toBe(
			404,
		);
		expect((await api("viewer", `${path}?refresh=yes`)).status).toBe(400);

		home.fail =
			"Error: EACCES /Users/home/.config/pulsar/settings.json (auth token=tok-home-leak)";
		clock += 4000;
		try {
			const r = await api<MachineDiagnostics>("viewer", `${path}?refresh=1`);
			expect(r.status).toBe(200);
			expect(r.body.report).toBeNull();
			expect(r.body.error).toBe(
				"doctor did not answer: Error: EACCES ~/.config/pulsar/settings.json (auth token=[redacted])",
			);
		} finally {
			home.fail = null;
			clock += 20_000;
		}
	});
});
