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
const doctorState = new Map<string, { runs: number; fail: string | null }>();

async function startNode(name: string): Promise<FedNode> {
	const s = { runs: 0, fail: null as string | null };
	doctorState.set(name, s);
	return startFed(name, {
		service: () => ({
			usage: { roots: () => ({}) as never, scan: false },
			diagnostics: {
				home: `/Users/${name}`,
				now: () => clock,
				doctor: async () => {
					s.runs++;
					return s.fail
						? { stdout: "", error: s.fail }
						: {
								stdout: `${JSON.stringify({
									version: VERSION,
									checks: [
										{
											group: "daemon",
											level: "ok",
											text: `daemon on ${name}`,
											fix: null,
										},
										{
											group: "mesh",
											level: "bad",
											text: `service /Users/${name}/LaunchAgents/p.plist missing (token=tok-${name}-secret)`,
											fix: "run `pulsar mesh on`",
										},
									],
								})}\n`,
								error: null,
							};
				},
			},
		}),
	});
}

let home: FedNode;
beforeAll(async () => {
	tailnet.add("phone");
	home = await startNode("home");
	const viewer = await startNode("viewer");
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
	test("GET /diagnostics skips doctor; GET /diagnostics/:machine runs, redacts & names", async () => {
		const list = await api<DiagnosticsReport>("viewer", "/diagnostics");
		expect(list.status).toBe(200);
		expect(list.body.machines.map((m) => [m.name, m.self, m.pending])).toEqual([
			["viewer", true, true],
			["home", false, true],
		]);
		expect([doctorState.get("home")!.runs, list.body.newest]).toEqual([
			0,
			VERSION,
		]);

		const r = await api<MachineDiagnostics>(
			"viewer",
			`/diagnostics/${home.service.machineId}`,
		);
		expect(r.body).toMatchObject({ name: "home", self: false, error: null });
		expect(r.body.report!.checks[1]).toMatchObject({
			text: "Service ~/LaunchAgents/p.plist missing (token=[redacted]).",
		});
		expect(JSON.stringify(r.body)).not.toMatch(/tok-home-secret|\/Users\/home/);
		expect(
			(await api<MachineDiagnostics>("viewer", "/diagnostics/viewer")).body,
		).toMatchObject({ self: true, name: "viewer" });
		expect(
			(await api<MachineDiagnostics>("viewer", "/diagnostics/home")).body,
		).toMatchObject({ machineId: home.service.machineId, name: "home" });
	});

	test("refresh=1 cache/debounce, unknown machine, failed doctor redaction & bad query", async () => {
		const path = `/diagnostics/${home.service.machineId}`;
		const st = doctorState.get("home")!;
		await api<MachineDiagnostics>("viewer", path);
		const before = st.runs;
		await api<MachineDiagnostics>("viewer", `${path}?refresh=1`);
		expect(st.runs).toBe(before);
		clock += 4000;
		expect(
			(await api<MachineDiagnostics>("viewer", `${path}?refresh=1`)).status,
		).toBe(200);
		expect(st.runs).toBe(before + 1);
		expect((await api("viewer", "/diagnostics/no-such-machine")).status).toBe(
			404,
		);
		expect((await api("viewer", `${path}?refresh=yes`)).status).toBe(400);

		st.fail =
			"Error: EACCES /Users/home/.config/pulsar/settings.json (auth token=tok-home-leak)";
		clock += 4000;
		try {
			const r = await api<MachineDiagnostics>("viewer", `${path}?refresh=1`);
			expect([r.body.report, r.body.error]).toEqual([
				null,
				"doctor did not answer: Error: EACCES ~/.config/pulsar/settings.json (auth token=[redacted])",
			]);
		} finally {
			st.fail = null;
			clock += 20_000;
		}
	});
});
