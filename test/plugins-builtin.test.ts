import { afterEach, describe, expect, spyOn, test } from "bun:test";
import { existsSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import * as netIdentity from "../src/net/identity.ts";
import { pluginsConfigPath } from "../src/paths.ts";
import {
	definePlugin,
	HTTP_TRANSPORT,
	MESH_EXTENSION,
	WEB_EXTENSION,
} from "../src/plugin-sdk.ts";
import { meshCommands } from "../src/plugins/builtin/mesh/cli.ts";
import { HttpTransport } from "../src/transport/http.ts";
import {
	operator,
	rejectionOf,
	restoreEnv,
	startDaemon,
	until,
} from "./helpers.ts";

const dirs: string[] = [];
const cleanups: Array<() => Promise<void>> = [];

afterEach(async () => {
	for (const c of cleanups.splice(0).reverse()) await c();
	for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
});

describe("built-in web and mesh plugins", () => {
	test("web serves extensions manifest, theme CSS, and assets; disabling web stops HTTP", async () => {
		const assetsDir = mkdtempSync(join(tmpdir(), "pulsar-webext-"));
		dirs.push(assetsDir);
		writeFileSync(join(assetsDir, "midnight.css"), ":root { --ds-bg: #000; }");
		writeFileSync(join(assetsDir, "ext.js"), "export function setup(){}");

		const skin = definePlugin({
			id: "midnight-skin",
			daemon(ctx) {
				ctx.contribute(WEB_EXTENSION, {
					assetsDir,
					themes: [
						{
							id: "midnight",
							label: "Midnight",
							colorScheme: "dark",
							mode: "selectable",
							cssFile: "midnight.css",
						},
					],
					views: [
						{
							id: "dash",
							title: "Dashboard",
							iframeUrl: "/p/office-3d/",
							fullscreen: true,
						},
					],
					scripts: [{ entry: "ext.js" }],
				});
			},
		});

		const d = await startDaemon({
			http: { port: 0 },
			plugins: {
				disableBuiltins: ["ssh", "ports", "artifacts"],
				inlinePlugins: [skin],
			},
		});
		cleanups.push(async () => {
			await d.daemon.stop();
			d.cleanup();
		});

		// Wait for local HTTP server from built-in `web` plugin.
		await until(() => d.daemon.appStatus().state === "serving");
		const st = d.daemon.appStatus();
		if (st.state !== "serving") throw new Error("expected serving");
		const base = st.url.replace(/\/+$/, "");

		// Even with passkeys present, local-only `web` MUST NOT hijack remote approvals.
		spyOn(d.daemon.service.passkeys, "any").mockReturnValue(true);
		expect(d.daemon.service.approvals.canAnswer()).toBe(false);

		// /api/plugins/web/extensions exposes skin's theme, view, and script.
		const extRes = await fetch(`${base}/api/plugins/web/extensions`, {
			headers: { "X-Pulsar": "1" },
		});
		expect(extRes.status).toBe(200);
		const manifest = (await extRes.json()) as {
			themes: Array<{ id: string; cssUrl: string }>;
			views: Array<{ id: string; iframeUrl: string; fullscreen?: boolean }>;
			scripts: Array<{ pluginId: string; entryUrl: string }>;
		};
		const skinTheme = manifest.themes.find((t) => t.id === "midnight");
		const skinView = manifest.views.find((v) => v.id === "dash");
		const skinScript = manifest.scripts.find(
			(s) => s.pluginId === "midnight-skin",
		);
		expect(skinTheme?.id).toBe("midnight");
		expect(skinView?.iframeUrl).toBe("/p/office-3d/");
		expect(skinView?.fullscreen).toBe(true);
		expect(skinScript?.pluginId).toBe("midnight-skin");

		// Theme CSS and script ESM load same-origin without X-Pulsar header.
		const cssRes = await fetch(`${base}${skinTheme!.cssUrl}`, {
			headers: { "Sec-Fetch-Site": "same-origin" },
		});
		expect(cssRes.status).toBe(200);
		expect(await cssRes.text()).toContain("--ds-bg: #000");

		const jsRes = await fetch(`${base}${skinScript!.entryUrl}`, {
			headers: { "Sec-Fetch-Site": "same-origin" },
		});
		expect(jsRes.status).toBe(200);
		expect(await jsRes.text()).toContain("export function setup");

		// Disabling `web` removes web plugin & shuts down HTTP (since mesh is dormant).
		await d.daemon.plugins.disable("web");
		await until(() => d.daemon.appStatus().state === "off");
	});

	test("disabling mesh removes pool.list and pool.change RPCs", async () => {
		const meshExt = definePlugin({
			id: "mesh-ext",
			daemon(ctx) {
				ctx.contribute(MESH_EXTENSION, {
					features: ["gpu-stats"],
					actions: { stats: () => ({ gpus: 2 }) },
				});
			},
		});

		const d = await startDaemon({
			http: false,
			plugins: { inlinePlugins: [meshExt] },
		});
		cleanups.push(async () => {
			await d.daemon.stop();
			d.cleanup();
		});

		const op = await operator();
		cleanups.push(async () => op.close());

		// While `mesh` is enabled (dormant), `pool.list` works.
		const pool = await op.call<{ owner: string | null }>("pool.list");
		expect(pool).toHaveProperty("entries");

		// Disabling `mesh` removes `pool.list` & `pool.change`.
		await d.daemon.plugins.disable("mesh");
		expect(
			((await rejectionOf(op.call("pool.list"))) as { code?: string }).code,
		).toBe("unknown_method");
	});

	test("mesh admits the owner's nodes and teammates by their verified identity, and nobody else", async () => {
		const OWNER = "me@example.com";
		const domain = "tail-fake.ts.net";
		const whois: Record<string, unknown> = {};
		const caller = (
			ip: string,
			login: string,
			userId: number,
			name: string,
			extra: { suffix?: string; tags?: string[] } = {},
		) => {
			whois[ip] = {
				Node: {
					StableID: `n-${name}`,
					ComputedName: name,
					Name: `${name}.${extra.suffix ?? domain}.`,
					...(extra.tags ? { Tags: extra.tags } : {}),
				},
				UserProfile: { ID: userId, LoginName: login, DisplayName: name },
			};
			return ip;
		};
		const own = caller("100.64.0.2", OWNER, 1, "laptop");
		const teammate = caller("100.64.0.3", "mate@example.com", 2, "mate");
		const sameLogin = caller("100.64.0.4", OWNER, 3, "lookalike", {
			suffix: "other.ts.net",
		});
		const stranger = caller("100.64.0.5", "eve@evil.com", 4, "eve", {
			suffix: "other.ts.net",
		});
		const tagged = caller("100.64.0.6", OWNER, 1, "server", {
			tags: ["tag:ci"],
		});
		const deniedOwn = caller("100.64.0.7", OWNER, 1, "lost-laptop");
		const deniedMate = caller("100.64.0.8", "mate@example.com", 2, "mate-2");
		const allowed = caller("100.64.0.9", "tagged-devices", 9, "allowed", {
			tags: ["tag:ci"],
		});
		const unknown = "100.64.0.10";

		const status = {
			BackendState: "Running",
			Self: {
				ID: "n-self",
				DNSName: `self.${domain}.`,
				HostName: "self",
				TailscaleIPs: ["100.64.0.1"],
				UserID: 1,
				Online: true,
			},
			User: { 1: { LoginName: OWNER } },
			CertDomains: [`self.${domain}`],
			Peer: {},
		};
		const run: netIdentity.TailscaleRunner = async (args) => {
			if (args[0] === "status")
				return { ok: true, stdout: JSON.stringify(status), stderr: "" };
			const ip = args[2]?.replace(/:\d+$/, "") ?? "";
			return args[0] === "whois" && whois[ip]
				? { ok: true, stdout: JSON.stringify(whois[ip]), stderr: "" }
				: { ok: false, stdout: "", stderr: "no match for IP:port" };
		};
		// The real runners would reach this machine's own Tailscale.
		const spies = [
			spyOn(netIdentity, "localApiRunner").mockReturnValue(run),
			spyOn(netIdentity, "tailscaleSelfOrWhy").mockResolvedValue({
				self: netIdentity.parseStatusSelf(status),
				why: "",
			}),
			spyOn(netIdentity, "ensureTailscaleCert").mockResolvedValue({
				cert: "",
				key: "",
			}),
		];
		cleanups.push(async () => {
			for (const s of spies) s.mockRestore();
		});

		const d = await startDaemon({
			http: false,
			remote: { mode: "tailscale", port: 7337 },
		});
		cleanups.push(async () => {
			await d.daemon.stop();
			d.cleanup();
		});
		const members = d.daemon.service.poolMembers;
		const verdict = (name: string, login: string, v: "allow" | "deny") =>
			members.set({
				nodeId: `n-${name}`,
				name,
				login,
				verdict: v,
				at: Date.now(),
			});
		verdict("lost-laptop", OWNER, "deny");
		verdict("mate-2", "mate@example.com", "deny");
		verdict("allowed", "tagged-devices", "allow");

		const provider = d.daemon.plugins.getContributions(HTTP_TRANSPORT)[0]!;
		let http!: HttpTransport;
		const started = await provider.value.start({
			onAddressesChanged: () => {},
			log: () => {},
			createHttp: async (opts) => {
				http = new HttpTransport(d.daemon.service, {
					identity: opts.identity as netIdentity.IdentityProvider,
					owner: opts.owner,
					...(opts.ownerId ? { ownerId: opts.ownerId } : {}),
					hosts: ["127.0.0.1"],
					port: 0,
					webRoot: null,
					plugins: d.daemon.pluginHttp,
				});
				await http.listen();
				return {
					url: http.url,
					hosts: ["127.0.0.1"],
					port: http.port,
					close: () => http.close(),
					activeStreamCount: 0,
				};
			},
		});
		cleanups.push(() => started.close());

		const hello = async (ip: string) => {
			const base = `http://127.0.0.1:${http.port}`;
			const res = await http.app.fetch(
				new Request(`${base}/fed/v1/hello`, {
					headers: { host: `127.0.0.1:${http.port}` },
				}),
				{
					incoming: { socket: { remoteAddress: ip, remotePort: 40_000 } },
					outgoing: {},
				} as never,
			);
			const body = (await res.json()) as { error?: { code: string } };
			return body.error?.code ?? res.status;
		};

		expect({
			own: await hello(own),
			teammate: await hello(teammate),
			allowed: await hello(allowed),
			sameLogin: await hello(sameLogin),
			stranger: await hello(stranger),
			tagged: await hello(tagged),
			deniedOwn: await hello(deniedOwn),
			deniedMate: await hello(deniedMate),
			unknown: await hello(unknown),
		}).toEqual({
			own: 200,
			teammate: 200,
			allowed: 200,
			sameLogin: "not_in_pool",
			stranger: "not_in_pool",
			tagged: "not_in_pool",
			deniedOwn: "not_in_pool",
			deniedMate: "not_in_pool",
			unknown: "not_identified",
		});
	});

	test("help for mesh on and off changes no settings", async () => {
		const home = mkdtempSync(join(tmpdir(), "pulsar-test-"));
		dirs.push(home);
		const previous = process.env.PULSAR_HOME;
		process.env.PULSAR_HOME = home;
		const log = spyOn(console, "log").mockImplementation(() => {});
		try {
			for (const args of [
				["off", "--help"],
				["on", "-h"],
			]) {
				expect(await meshCommands[0]!.run(args, {} as never)).toBe(0);
				expect(log.mock.calls.flat().join("")).toContain("Usage: pulsar mesh");
				expect(existsSync(pluginsConfigPath())).toBe(false);
			}
		} finally {
			log.mockRestore();
			restoreEnv("PULSAR_HOME", previous);
		}
	});

	test("the pages of the ssh, ports and artifacts plugins are loaded by the app", async () => {
		const d = await startDaemon({ http: { port: 0 } });
		cleanups.push(async () => {
			await d.daemon.stop();
			d.cleanup();
		});
		const scripts = d.daemon.plugins
			.getContributions(WEB_EXTENSION)
			.filter((e) => e.value.scripts?.some((s) => s.entry === "extension.js"))
			.map((e) => String(e.pluginId));
		expect(scripts.sort()).toEqual(["artifacts", "ports", "ssh"]);
	});
});
