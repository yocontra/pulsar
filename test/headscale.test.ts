import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import {
	chmodSync,
	copyFileSync,
	mkdtempSync,
	readFileSync,
	renameSync,
	rmSync,
	utimesSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
	classifyControlUrl,
	controlFromSuffix,
	controlLabel,
	readControlPlane,
} from "../src/net/control.ts";
import {
	type Identity,
	parseWhois,
	type RunResult,
} from "../src/net/identity.ts";
import { inspectCert, watchTlsFiles } from "../src/net/tls.ts";
import { isOwner, PoolMembers } from "../src/service/pool-members.ts";
import {
	probePeerPulsar,
	readTailscale,
	rpIdCheck,
} from "../src/setup/mesh.ts";
import { HttpTransport } from "../src/transport/http.ts";
import { createHttpRig, createServiceRig } from "./http-harness.ts";

const FIX = join(import.meta.dir, "fixtures", "headscale");
const sample = (f: string) =>
	JSON.parse(readFileSync(join(FIX, f), "utf8")) as unknown;
const DNS = "studio.mesh.corp.example";
const NOW = Date.parse("2027-01-15T00:00:00Z");
const run =
	(answers: Record<string, Partial<RunResult>>) => async (args: string[]) =>
		({
			ok: false,
			stdout: "",
			stderr: "no",
			...answers[args.join(" ")],
		}) as RunResult;

test("controlUrl, readTailscale, whois, ownership & peer probe", async () => {
	expect([
		classifyControlUrl("https://controlplane.tailscale.com").kind,
		classifyControlUrl("https://tailscale.com.evil.example").kind,
		controlFromSuffix("tail1234.ts.net").kind,
		controlFromSuffix("ts.net.corp.example").kind,
	]).toEqual(["tailscale", "custom", "tailscale", "custom"]);

	const prefs = JSON.stringify(sample("prefs-a.json"));
	const c = await readControlPlane(
		run({ "debug prefs": { ok: true, stdout: prefs } }),
		"mesh.corp.example",
	);
	expect([c, controlLabel(c)]).toEqual([
		{ kind: "custom", url: "https://pulsar-hs-control" },
		"self-hosted (pulsar-hs-control)",
	]);

	const ts = await readTailscale(
		run({
			"status --json": {
				ok: true,
				stdout: JSON.stringify(sample("status-a.json")),
			},
			"debug prefs": { ok: true, stdout: prefs },
		}),
	);
	if (ts.kind !== "running") throw new Error(ts.kind);
	expect([
		ts.control.kind,
		ts.self.dnsName,
		ts.peers.map((p) => [p.name, p.sameUser, p.tagged]),
	]).toEqual([
		"custom",
		"pulsar-hs-a.mesh.corp.example",
		[
			["pulsar-hs-b", true, false],
			["pulsar-hs-tagged", false, true],
		],
	]);

	expect(parseWhois(sample("whois-b.json"))).toEqual({
		login: "ada",
		userId: "1",
		node: "pulsar-hs-b",
		nodeId: "2",
		displayName: "ada",
		os: "linux",
	});
	expect([
		parseWhois(sample("whois-tagged.json"))!.login,
		isOwner({ login: "ADA", userId: "1" }, "ada", "1"),
		isOwner({ login: "ada", userId: "7" }, "ada", "1"),
		isOwner({ login: "ada", userId: "7" }, "ada", null),
	]).toEqual(["tagged-devices", true, false, true]);

	const members = new PoolMembers(null);
	const caller: Identity = {
		login: "ada",
		userId: "7",
		node: "x",
		nodeId: "9",
	};
	expect([
		members.admitsCaller(caller, "ada", "1"),
		members.admitsCaller({ ...caller, userId: "1" }, "ada", "1"),
	]).toEqual([false, true]);

	const urls: string[] = [];
	const fakeFetch = (async (u: string) => {
		urls.push(u);
		return new Response("{}", { status: 404 });
	}) as unknown as typeof fetch;
	await probePeerPulsar(
		"pulsar-hs-b.mesh.corp.example",
		7337,
		fakeFetch,
		100,
		"mesh.corp.example",
	);
	await probePeerPulsar(
		"evil.example.com",
		7337,
		fakeFetch,
		100,
		"mesh.corp.example",
	);
	expect(urls).toEqual([
		"https://pulsar-hs-b.mesh.corp.example:7337/fed/v1/hello",
	]);
});

describe("operator certificate, watchTlsFiles & Headscale HTTP", () => {
	let dir: string;
	let rig: ReturnType<typeof createServiceRig>;
	const files = (name: string, ca = true) => ({
		cert: join(FIX, `${name}.crt`),
		key: join(dir, `${name}.key`),
		...(ca ? { ca: join(FIX, "root.crt") } : {}),
	});

	beforeAll(() => {
		dir = mkdtempSync(join(tmpdir(), "pulsar-byo-"));
		for (const k of ["node", "long"]) {
			copyFileSync(join(FIX, `${k}.key`), join(dir, `${k}.key`));
			chmodSync(join(dir, `${k}.key`), 0o600);
		}
		rig = createServiceRig({
			prefix: "hs-http",
			tempDir: true,
			machine: "pulsar-hs-a",
		});
	});
	afterAll(() => {
		rig.close();
		rmSync(dir, { recursive: true, force: true });
	});

	test("inspectCert explains a wrong kind, order or lifetime of certificate", () => {
		const check = (f: Parameters<typeof inspectCert>[0]) =>
			inspectCert(f, DNS, { now: NOW, env: {} });
		expect(check(files("client")).problems.join()).toContain("serverAuth");
		const misordered = check({
			...files("node"),
			cert: join(FIX, "misordered.crt"),
		});
		expect(misordered.problems.join()).toContain("server certificate first");
		expect(misordered.problems.join()).toContain("order is leaf");
		const long = check(files("long"));
		expect(long.ok).toBe(true);
		expect(long.notes.join()).toContain("825 days");
	});

	test("inspectCert & watchTlsFiles", async () => {
		const chk = (f = files("node"), dns = DNS, now = NOW) =>
			inspectCert(f, dns, { now, env: {} });
		expect(chk()).toMatchObject({
			ok: true,
			problems: [],
			notes: [],
			issuer: "Test Intermediate",
		});
		expect(chk().untrusted).toBeUndefined();
		expect([
			chk(files("node"), "other.mesh.corp.example").problems[0],
			chk(files("node"), DNS, NOW + 400 * 86_400_000).problems.join(),
			chk(files("node", false)).untrusted,
			chk({ ...files("node"), key: join(dir, "long.key") }).problems.join(),
		]).toEqual([
			expect.stringContaining("not for other.mesh.corp.example"),
			expect.stringContaining("expired"),
			expect.stringContaining("--ca"),
			expect.stringContaining("is not the key"),
		]);

		const [cert, key] = [join(dir, "watched.crt"), join(dir, "watched.key")];
		writeFileSync(cert, "a");
		writeFileSync(key, "k");
		const changed = Promise.withResolvers<void>();
		const stop = watchTlsFiles({ cert, key }, changed.resolve, 20);
		try {
			writeFileSync(`${cert}.new`, "renewed");
			renameSync(`${cert}.new`, cert);
			utimesSync(cert, new Date(), new Date(Date.now() + 5000));
			await changed.promise;
		} finally {
			stop();
		}
	});

	test("RP id, Host/Origin & userId enforcement", async () => {
		expect([
			rpIdCheck("studio.mesh.corp.example", "corp.example"),
			rpIdCheck("studio.mesh.corp.example", "other.example"),
		]).toEqual([null, { bad: expect.stringContaining("rpId") }]);

		const t = new HttpTransport(rig.service, {
			identity: { identify: async () => null },
			owner: "ada",
			ownerId: "1",
			hosts: ["100.64.0.1"],
			port: 7337,
			tls: { cert: join(FIX, "node.crt"), key: join(FIX, "node.key") },
			publicName: "pulsar-hs-a.mesh.corp.example",
			webRoot: null,
		});
		const raw = t as unknown as { boundPort: number; computeOrigins(): void };
		raw.boundPort = 7337;
		raw.computeOrigins();
		expect([t.url, t.relyingParty().rpId]).toEqual([
			"https://pulsar-hs-a.mesh.corp.example:7337/",
			"mesh.corp.example",
		]);
		const get = (h: Record<string, string>) =>
			t.app.request("/api/v1/hello", { headers: { "X-Pulsar": "1", ...h } });
		expect([
			(await get({ Host: "pulsar-hs-a.mesh.corp.example:7337" })).status,
			(await get({ Host: "pulsar-hs-a.tail1234.ts.net:7337" })).status,
			(
				await get({
					Host: "pulsar-hs-a.mesh.corp.example:7337",
					Origin: "https://evil.corp.example",
				})
			).status,
		]).toEqual([403, 421, 403]);

		let userId = "7";
		const httpRig = await createHttpRig({
			prefix: "hs-owner",
			tempDir: true,
			machine: "a",
			owner: "ada",
			identity: {
				identify: async () => ({
					login: "ada",
					userId,
					node: "x",
					nodeId: "n",
				}),
			},
			http: { ownerId: "1" },
		});
		try {
			const other = await httpRig.api("/api/v1/agents?limit=1", {
				headers: { Connection: "close" },
			});
			expect([
				other.status,
				((await other.json()) as { error: { code: string } }).error.code,
			]).toEqual([403, "not_owner"]);
			userId = "1";
			expect(
				(
					await httpRig.api("/api/v1/agents?limit=1", {
						headers: { Connection: "close" },
					})
				).status,
			).toBe(200);
		} finally {
			await httpRig.close();
		}
	});
});
