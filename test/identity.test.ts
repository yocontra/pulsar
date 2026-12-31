import { describe, expect, test } from "bun:test";
import { execFileSync } from "node:child_process";
import { chmodSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { createServer as createHttpServer } from "node:http";
import { join } from "node:path";
import { remoteConfig } from "../src/net/config.ts";
import {
	certsDisabled,
	ENABLE_HTTPS_HINT,
	ensureTailscaleCert,
	fetchCert,
	IdentityUnavailable,
	isTailscaleAddr,
	localApiRunner,
	normalizeAddr,
	parseStatusSelf,
	parseWhois,
	type RunResult,
	StaticIdentity,
	TailscaleIdentity,
	whoisTarget,
} from "../src/net/identity.ts";
import { discoverLocalApi, localApiGet } from "../src/net/localapi.ts";
import { checkBindAddress } from "../src/transport/http.ts";
import { withTempDir } from "./helpers.ts";

const fx = (name: string): unknown =>
	JSON.parse(
		readFileSync(join(import.meta.dir, "fixtures", "tailscale", name), "utf8"),
	);
function runner(results: Record<string, RunResult>) {
	const calls: string[][] = [];
	return {
		calls,
		run: async (args: string[]) => {
			calls.push(args);
			return results[args[0]!] ?? { ok: false, stdout: "", stderr: "nope" };
		},
	};
}

describe("tailscale identity, cache, certs & LocalAPI", () => {
	test("whois/status parsing, normalization, StaticIdentity & bind validation", async () => {
		const user = fx("whois.json");
		expect([
			parseWhois(user, "tail1234.ts.net")?.sharedOperator,
			parseWhois(user, "ts.net")?.sharedOperator,
			parseWhois(fx("whois-tagged.json"), "tail1234.ts.net")?.sharedOperator,
			parseWhois(null),
		]).toEqual([
			JSON.stringify(["tailscale", "tail1234.ts.net", "1234567890"]),
			undefined,
			undefined,
			null,
		]);
		expect(parseWhois(user)).toMatchObject({
			login: "me@example.com",
			node: "iphone",
			userId: "1234567890",
		});
		expect(parseStatusSelf(fx("status.json"))).toMatchObject({
			dnsName: "studio.tail1234.ts.net",
			ownerLogin: "me@example.com",
			certDomains: ["studio.tail1234.ts.net"],
		});
		expect(
			parseStatusSelf({
				...(fx("status.json") as object),
				BackendState: "Stopped",
			}),
		).toBeNull();
		expect([
			normalizeAddr("::ffff:100.64.0.1"),
			whoisTarget("fd7a:115c:a1e0::1", 443),
			isTailscaleAddr("100.64.0.1"),
			isTailscaleAddr("100.128.0.1"),
			isTailscaleAddr("fd7a:115c:a1e0:ab12::1"),
			isTailscaleAddr("fd00::1"),
		]).toEqual([
			"100.64.0.1",
			"[fd7a:115c:a1e0::1]:443",
			true,
			false,
			true,
			false,
		]);

		const st = new StaticIdentity("dev@example.com", "laptop");
		expect([
			await st.identify("::ffff:127.0.0.1"),
			await st.identify("100.64.0.9"),
		]).toEqual([
			{ login: "dev@example.com", node: "laptop", nodeId: "dev" },
			null,
		]);
		expect([
			remoteConfig({}, { remote: true }),
			remoteConfig({ PULSAR_REMOTE: "0" }, { remote: true }),
			remoteConfig({ PULSAR_DEV_IDENTITY: "me@x" }, {}),
		]).toEqual([
			{ mode: "tailscale", port: 7337 },
			{ mode: "off" },
			{ mode: "dev", login: "me@x", port: 7337 },
		]);
		expect(() => checkBindAddress("0.0.0.0", true)).toThrow();
		expect(() => checkBindAddress("100.101.102.103", true)).not.toThrow();
	});

	test("TailscaleIdentity caching, concurrency cap & persisted cache", async () => {
		const ok = {
			ok: true,
			stdout: JSON.stringify(fx("whois.json")),
			stderr: "",
		};
		const r = runner({ whois: ok });
		const id = new TailscaleIdentity({ run: r.run });
		expect(await id.identify("100.90.80.70", 50000)).toMatchObject({
			login: "me@example.com",
		});
		await id.identify("::ffff:100.90.80.70", 50001);
		expect(r.calls).toEqual([["whois", "--json", "100.90.80.70"]]);

		const failId = new TailscaleIdentity({
			run: runner({}).run,
			waitMs: 80,
			retryMs: 20,
		});
		await expect(failId.identify("100.90.80.70", 1)).rejects.toBeInstanceOf(
			IdentityUnavailable,
		);
		expect(await failId.identify("127.0.0.1", 1)).toBeNull();
		expect(
			await new TailscaleIdentity({
				run: runner({
					whois: { ok: false, stdout: "", stderr: "no match for IP:port" },
				}).run,
			}).identify("100.64.0.8", 3),
		).toBeNull();

		let [peak, running] = [0, 0];
		const gates: Array<() => void> = [];
		const flood = new TailscaleIdentity({
			run: async () => {
				peak = Math.max(peak, ++running);
				await new Promise<void>((res) => gates.push(res));
				running--;
				return ok;
			},
			maxConcurrent: 2,
			maxQueued: 2,
		});
		const settle = <T>(p: Promise<T>) =>
			p.then(
				(v) => v,
				(e: Error) => e,
			);
		const same = Array.from({ length: 4 }, (_, i) =>
			settle(flood.identify("100.90.80.70", 1000 + i)),
		);
		const many = Array.from({ length: 6 }, (_, i) =>
			settle(flood.identify(`100.90.80.${i + 1}`, 5)),
		);
		await new Promise((res) => setTimeout(res, 10));
		while (gates.length || running) {
			gates.shift()?.();
			await new Promise((res) => setTimeout(res, 1));
		}
		expect(peak).toBe(2);
		expect(
			(await Promise.all(same)).every(
				(v) => !(v instanceof Error) && v?.login === "me@example.com",
			),
		).toBe(true);
		expect(
			(await Promise.all(many)).some((v) => v instanceof IdentityUnavailable),
		).toBe(true);

		await withTempDir("pulsar-idcache-", async (dir) => {
			const file = join(dir, "state", "identity-cache.json");
			const first = new TailscaleIdentity({
				run: runner({ whois: ok }).run,
				file,
			});
			await first.identify("100.90.80.70", 1);
			await first.save();
			if (process.platform !== "win32")
				expect(statSync(file).mode & 0o777).toBe(0o600);

			writeFileSync(
				file,
				JSON.stringify({
					v: 1,
					entries: [
						{
							addr: "100.90.80.70",
							at: Date.now() - 1000,
							value: { login: "me@example.com", node: "iphone", nodeId: "n" },
						},
					],
				}),
			);
			const reassigned = new TailscaleIdentity({
				run: runner({
					whois: { ok: false, stdout: "", stderr: "no match for IP:port" },
				}).run,
				file,
			});
			expect(await reassigned.identify("100.90.80.70", 1)).toMatchObject({
				login: "me@example.com",
			});
			await new Promise((res) => setTimeout(res, 20));
			expect(await reassigned.identify("100.90.80.70", 2)).toBeNull();
		});
	});

	test("fetchCert, LocalAPI discovery & HTTP Basic auth", async () => {
		await withTempDir("pulsar-tls-", async (dir) => {
			const okRun = runner({ cert: { ok: true, stdout: "", stderr: "" } });
			await fetchCert("a.ts.net", { dir, run: okRun.run });
			expect(okRun.calls[0]).toEqual([
				"cert",
				"--cert-file",
				join(dir, "a.ts.net.crt"),
				"--key-file",
				join(dir, "a.ts.net.key"),
				"a.ts.net",
			]);
			const dis = "your Tailscale account does not support getting TLS certs";
			expect(certsDisabled(dis)).toBe(true);
			await expect(
				fetchCert("a.ts.net", {
					dir,
					run: runner({ cert: { ok: false, stdout: "", stderr: dis } }).run,
				}),
			).rejects.toThrow(ENABLE_HTTPS_HINT);
		});

		const body = JSON.stringify(fx("whois.json"));
		const cli = runner({ whois: { ok: true, stdout: body, stderr: "" } });
		const gotPaths: string[] = [];
		expect(
			(
				await localApiRunner({
					fallback: cli.run,
					discover: () => ({ kind: "tcp", port: 41112, token: "t" }),
					get: async (_ep, path) => {
						gotPaths.push(path);
						return { status: 200, body };
					},
				})(["whois", "--json", "[fd7a:115c:a1e0::1]:443"])
			).ok,
		).toBe(true);
		const statusBody = JSON.stringify(fx("status.json"));
		const statusCli = runner({
			status: { ok: true, stdout: statusBody, stderr: "" },
		});
		expect(
			await localApiRunner({
				fallback: statusCli.run,
				discover: () => ({ kind: "tcp", port: 41112, token: "t" }),
				get: async (_ep, path) => {
					gotPaths.push(path);
					return { status: 200, body: statusBody };
				},
			})(["status", "--json"]),
		).toEqual({ ok: true, stdout: statusBody, stderr: "" });
		expect(statusCli.calls).toEqual([]);
		expect(gotPaths).toContain("/localapi/v0/status");
		// Non-200 status falls back to CLI.
		expect(
			await localApiRunner({
				fallback: statusCli.run,
				discover: () => ({ kind: "tcp", port: 41112, token: "t" }),
				get: async () => ({ status: 500, body: "err" }),
			})(["status", "--json"]),
		).toEqual({ ok: true, stdout: statusBody, stderr: "" });
		expect(statusCli.calls).toEqual([["status", "--json"]]);

		// A LocalAPI that is away for a moment is used again when it comes back.
		const found = [null, { kind: "tcp", port: 41112, token: "t" }] as const;
		let looks = 0;
		let clock = 1;
		const later = localApiRunner({
			now: () => clock,
			fallback: async () => ({ ok: true, stdout: "cli", stderr: "" }),
			discover: () => found[Math.min(looks++, 1)]!,
			get: async () => ({ status: 200, body: "api" }),
		});
		expect((await later(["status", "--json"])).stdout).toBe("cli");
		expect((await later(["status", "--json"])).stdout).toBe("cli");
		expect(looks).toBe(1);
		clock += 30_000;
		expect((await later(["status", "--json"])).stdout).toBe("api");

		// ensureTailscaleCert reuses a valid cert with enough days left, and falls
		// back to an existing valid cert if renewal fails.
		await withTempDir("pulsar-ensure-cert-", async (dir) => {
			const crt = join(dir, "studio.tail1234.ts.net.crt");
			const key = join(dir, "studio.tail1234.ts.net.key");
			const makeCert = (days: number) => {
				execFileSync(
					"openssl",
					[
						"req",
						"-x509",
						"-newkey",
						"ec",
						"-pkeyopt",
						"ec_paramgen_curve:P-256",
						"-nodes",
						"-days",
						String(days),
						"-subj",
						"/CN=studio.tail1234.ts.net",
						"-addext",
						"basicConstraints=CA:FALSE",
						"-addext",
						"subjectAltName=DNS:studio.tail1234.ts.net",
						"-keyout",
						key,
						"-out",
						crt,
					],
					{ stdio: "ignore" },
				);
				chmodSync(key, 0o600);
			};
			makeCert(30);
			const reuseRun = runner({ cert: { ok: true, stdout: "", stderr: "" } });
			const reused = await ensureTailscaleCert("studio.tail1234.ts.net", {
				dir,
				run: reuseRun.run,
				minDays: 14,
			});
			expect(reused).toEqual({ cert: crt, key });
			expect(reuseRun.calls).toEqual([]);

			makeCert(5);
			const logs: string[] = [];
			const failRun = runner({
				cert: { ok: false, stdout: "", stderr: "network down" },
			});
			const fallbackCert = await ensureTailscaleCert("studio.tail1234.ts.net", {
				dir,
				run: failRun.run,
				minDays: 14,
				log: (l) => logs.push(l),
			});
			expect(fallbackCert).toEqual({ cert: crt, key });
			expect(failRun.calls.length).toBe(1);
			expect(logs[0]).toContain("continuing with existing cert");
		});
		expect(
			await new TailscaleIdentity({
				run: localApiRunner({
					fallback: cli.run,
					discover: () => ({ kind: "tcp", port: 41112, token: "t" }),
					get: async () => ({ status: 404, body: "no match" }),
				}),
			}).identify("100.90.80.70", 1),
		).toBeNull();
		expect(
			await discoverLocalApi({
				platform: "darwin",
				home: "/Users/me",
				fs: {
					readlink: async () => "56986",
					readFile: async () => "secret\n",
					readdir: async () => [],
					isSocket: async () => false,
				},
			}),
		).toEqual({ kind: "tcp", port: 56986, token: "secret" });
		expect(
			await discoverLocalApi({
				platform: "linux",
				fs: {
					readlink: async () => "",
					readFile: async () => "",
					readdir: async () => [],
					isSocket: async (p) => p === "/var/run/tailscale/tailscaled.sock",
				},
			}),
		).toEqual({ kind: "unix", path: "/var/run/tailscale/tailscaled.sock" });

		const seen: Record<string, string | undefined> = {};
		const srv = createHttpServer((req, res) => {
			seen.auth = req.headers.authorization;
			seen.csrf = req.headers["sec-tailscale"] as string | undefined;
			res.writeHead(200).end(body);
		});
		await new Promise<void>((done) => srv.listen(0, "127.0.0.1", done));
		try {
			const port = (srv.address() as { port: number }).port;
			expect(
				await localApiGet(
					{ kind: "tcp", port, token: "tok" },
					"/localapi/v0/whois?addr=x",
					2000,
				),
			).toEqual({ status: 200, body });
			expect(seen).toEqual({
				auth: `Basic ${Buffer.from(":tok").toString("base64")}`,
				csrf: "localapi",
			});
		} finally {
			srv.close();
		}
	});
});
