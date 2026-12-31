import { afterAll, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { TailscaleRunner } from "../src/net/identity.ts";
import {
	disableFunnelIfOwned,
	extractFunnelEnableUrl,
	type FetchLike,
	openBrowserUrl,
	parseFunnelStatus,
	probeRemoteMcpHealth,
	resolveConnectorAlias,
	waitForLocalHealth,
} from "../src/remote-mcp/setup.ts";
import { parseTailscaleState } from "../src/setup/mesh.ts";
import {
	type CommandResult,
	restartService,
	type ServiceEnv,
} from "../src/setup/service.ts";

const tempDirs: string[] = [];
afterAll(() => {
	for (const d of tempDirs) rmSync(d, { recursive: true, force: true });
});

function makeTempDir() {
	const dir = mkdtempSync(join(tmpdir(), "pulsar-rmcp-setup-"));
	tempDirs.push(dir);
	return dir;
}

const TS_RUNNING_JSON = JSON.stringify({
	BackendState: "Running",
	Version: "1.106.7",
	Self: {
		DNSName: "mac.tail123.ts.net.",
		HostName: "mac",
		TailscaleIPs: ["100.64.0.1"],
		UserID: 1,
	},
	CurrentTailnet: { MagicDNSEnabled: true },
	User: { "1": { LoginName: "user@example.com" } },
});

const FUNNEL_ONLY_7338 = JSON.stringify({
	TCP: { "443": { HTTPS: true } },
	Web: {
		"mac.tail123.ts.net:443": {
			Handlers: { "/": { Proxy: "http://127.0.0.1:7338" } },
		},
	},
	AllowFunnel: { "mac.tail123.ts.net:443": true },
});

const FUNNEL_WITH_EXTRA = JSON.stringify({
	Web: {
		"mac.tail123.ts.net:443": {
			Handlers: {
				"/": { Proxy: "http://127.0.0.1:7338" },
				"/other": { Proxy: "http://127.0.0.1:9000" },
			},
		},
	},
	AllowFunnel: { "mac.tail123.ts.net:443": true },
});

function fakeTsRunner(
	funnelOut: string,
	calls: string[][] = [],
): TailscaleRunner {
	return async (args) => {
		calls.push(args);
		if (args[0] === "status") {
			return { ok: true, stdout: TS_RUNNING_JSON, stderr: "" };
		}
		if (args[0] === "funnel" && args[1] === "status") {
			return { ok: true, stdout: funnelOut, stderr: "" };
		}
		if (args[0] === "funnel" && args[1] === "reset") {
			return { ok: true, stdout: "", stderr: "" };
		}
		return { ok: false, stdout: "", stderr: "unexpected" };
	};
}

describe("resolveConnectorAlias", () => {
	test("accepts canonical names and friendly aliases", () => {
		expect(resolveConnectorAlias("claude-duet")).toBe("claude-duet");
		expect(resolveConnectorAlias("duet")).toBe("claude-duet");
		expect(resolveConnectorAlias("CLAUDE")).toBe("claude-duet");
		expect(resolveConnectorAlias("grok")).toBe("grok-bot");
		expect(resolveConnectorAlias("xai")).toBe("grok-bot");
		expect(resolveConnectorAlias("dot")).toBe("chatgpt-dot");
		expect(resolveConnectorAlias("chatgpt")).toBe("chatgpt-dot");
		expect(resolveConnectorAlias("muse")).toBe("muse-agent");
		expect(resolveConnectorAlias("gemini")).toBe("gemini-agent");
		expect(resolveConnectorAlias("cloud")).toBe("cloud-mcp");
		expect(resolveConnectorAlias("mcp")).toBe("cloud-mcp");
		expect(resolveConnectorAlias("unknown-agent")).toBeNull();
		expect(resolveConnectorAlias("   ")).toBeNull();
	});
});

describe("extractFunnelEnableUrl", () => {
	test("extracts tailnet approval URL and trims punctuation", () => {
		const raw =
			"Funnel is not enabled.\nTo enable, visit:\n\n  https://login.tailscale.com/f/funnel?node=abc123.\n";
		expect(extractFunnelEnableUrl(raw)).toBe(
			"https://login.tailscale.com/f/funnel?node=abc123",
		);
		expect(extractFunnelEnableUrl("no url here")).toBeNull();
	});
});

describe("parseFunnelStatus", () => {
	test("parses JSON matching port, extra targets, and empty config", () => {
		expect(parseFunnelStatus(FUNNEL_ONLY_7338, 7338)).toEqual({
			active: true,
			publicUrl: "https://mac.tail123.ts.net",
			otherTargets: [],
		});
		expect(parseFunnelStatus(FUNNEL_WITH_EXTRA, 7338)).toEqual({
			active: true,
			publicUrl: "https://mac.tail123.ts.net",
			otherTargets: ["http://127.0.0.1:9000"],
		});
		expect(parseFunnelStatus("{}", 7338)).toEqual({
			active: false,
			publicUrl: null,
			otherTargets: [],
		});
		expect(parseFunnelStatus("No serve config", 7338)).toEqual({
			active: false,
			publicUrl: null,
			otherTargets: [],
		});
	});

	test("falls back to plain-text status format", () => {
		const text = `
https://mac.tail123.ts.net (Funnel on)
|-- / proxy http://127.0.0.1:7338
|-- /api proxy http://localhost:8080
`;
		expect(parseFunnelStatus(text, 7338)).toEqual({
			active: true,
			publicUrl: "https://mac.tail123.ts.net",
			otherTargets: ["http://localhost:8080"],
		});
	});
});

describe("disableFunnelIfOwned", () => {
	test("resets only when our port is the sole active Funnel target", async () => {
		const calls1: string[][] = [];
		expect(
			await disableFunnelIfOwned(7338, fakeTsRunner(FUNNEL_ONLY_7338, calls1)),
		).toEqual({
			action: "reset",
		});
		expect(calls1.some((c) => c[0] === "funnel" && c[1] === "reset")).toBe(
			true,
		);

		const calls2: string[][] = [];
		expect(
			await disableFunnelIfOwned(7338, fakeTsRunner(FUNNEL_WITH_EXTRA, calls2)),
		).toEqual({
			action: "skipped",
			reason: "other Tailscale routes are active",
		});
		expect(calls2.some((c) => c[0] === "funnel" && c[1] === "reset")).toBe(
			false,
		);

		const own = JSON.parse(FUNNEL_ONLY_7338);
		const node = "mac.tail123.ts.net";
		for (const extra of [
			{
				Web: {
					...own.Web,
					[`${node}:8443`]: {
						Handlers: { "/": { Proxy: "http://[::1]:3000" } },
					},
				},
			},
			{
				Web: {
					...own.Web,
					[`${node}:8443`]: { Handlers: { "/": { Text: "hi" } } },
				},
			},
			{
				Web: {
					[`${node}:443`]: {
						Handlers: {
							...own.Web[`${node}:443`].Handlers,
							"/files": { Path: "/srv" },
						},
					},
				},
			},
			{ TCP: { ...own.TCP, "2222": { TCPForward: "127.0.0.1:22" } } },
			{ Services: { "svc:web": { TCP: { "443": { HTTPS: true } } } } },
		]) {
			const calls: string[][] = [];
			const runner = fakeTsRunner(JSON.stringify({ ...own, ...extra }), calls);
			expect((await disableFunnelIfOwned(7338, runner)).action).toBe("skipped");
			expect(calls.some((c) => c[1] === "reset")).toBe(false);
		}
		const text = `
https://${node} (Funnel on)
|-- / proxy http://127.0.0.1:7338

https://${node}:8443 (tailnet only)
|-- / proxy http://127.0.0.1:3000
`;
		expect(parseFunnelStatus(text, 7338)).toMatchObject({
			active: true,
			otherTargets: ["http://127.0.0.1:3000"],
		});

		const calls3: string[][] = [];
		expect(
			await disableFunnelIfOwned(7338, fakeTsRunner("{}", calls3)),
		).toEqual({
			action: "none",
		});
		expect(calls3.some((c) => c[0] === "funnel" && c[1] === "reset")).toBe(
			false,
		);
	});
});

test("openBrowserUrl reports a missing opener", async () => {
	if (process.platform === "win32") return;
	const path = process.env.PATH;
	process.env.PATH = makeTempDir();
	try {
		expect(await openBrowserUrl("https://example.com")).toBe(false);
	} finally {
		process.env.PATH = path;
	}
});

describe("probeRemoteMcpHealth and waitForLocalHealth", () => {
	test("reports healthy local, Funnel, and public OAuth endpoints", async () => {
		const server = createServer((req, res) => {
			if (req.url === "/health") {
				res.writeHead(200, { "content-type": "application/json" });
				res.end(JSON.stringify({ ok: true }));
				return;
			}
			res.writeHead(404).end();
		});
		await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
		const port = (server.address() as AddressInfo).port;
		try {
			expect(await waitForLocalHealth(port, { timeoutMs: 1000 })).toBe(true);
			const funnelJson = FUNNEL_ONLY_7338.replaceAll("7338", String(port));
			const publicFetch: FetchLike = async (input, init) => {
				const url = String(input);
				if (url.startsWith(`http://127.0.0.1:${port}/`)) {
					return fetch(input, init);
				}
				if (url === "https://mac.tail123.ts.net/health") {
					return new Response(JSON.stringify({ ok: true }), { status: 200 });
				}
				if (
					url ===
					"https://mac.tail123.ts.net/.well-known/oauth-protected-resource"
				) {
					return new Response("{}", { status: 200 });
				}
				return new Response("not found", { status: 404 });
			};
			const health = await probeRemoteMcpHealth(
				{ enabled: true, port, publicUrl: "https://mac.tail123.ts.net" },
				{ fetchFn: publicFetch, runTailscaleFn: fakeTsRunner(funnelJson) },
			);
			expect(health.localOk).toBe(true);
			expect(health.funnel.active).toBe(true);
			expect(health.publicOk).toBe(true);
			expect(health.publicOAuthOk).toBe(true);
			expect(health.publicError).toBeUndefined();
		} finally {
			await new Promise<void>((r) => server.close(() => r()));
		}
	});

	test("reports local down, Funnel inactive, and public 502", async () => {
		const fetchFail: FetchLike = async (input) => {
			const url = String(input);
			if (url.includes("/health") && url.includes("127.0.0.1")) {
				throw new Error("connection refused");
			}
			return new Response("bad gateway", { status: 502 });
		};
		const health = await probeRemoteMcpHealth(
			{
				enabled: true,
				port: 1,
				publicUrl: "https://mac.tail123.ts.net",
			},
			{ fetchFn: fetchFail, runTailscaleFn: fakeTsRunner("No serve config") },
		);
		expect(health.localOk).toBe(false);
		expect(health.funnel.active).toBe(false);
		expect(health.publicOk).toBe(false);
		expect(health.publicError).toBe("HTTP 502");
	});
});

describe("restartService", () => {
	function makeEnv(
		platform: NodeJS.Platform,
		kind: "launchd" | "systemd" | "schtasks" | null,
		calls: Array<[string, string[]]>,
	): ServiceEnv {
		const dir = makeTempDir();
		mkdirSync(dir, { recursive: true });
		if (kind) {
			writeFileSync(
				join(dir, "service.json"),
				JSON.stringify({ kind, file: join(dir, "svc") }),
			);
		}
		return {
			platform,
			home: dir,
			uid: 501,
			node: process.execPath,
			installDir: dir,
			stateDir: dir,
			env: {},
			run: async (cmd, args): Promise<CommandResult> => {
				calls.push([cmd, args]);
				return { ok: true, stdout: "", stderr: "" };
			},
		};
	}

	test("restarts launchd, systemd, and schtasks services", async () => {
		const launchdCalls: Array<[string, string[]]> = [];
		expect(
			await restartService(makeEnv("darwin", "launchd", launchdCalls)),
		).toEqual({
			ok: true,
			why: "",
		});
		expect(launchdCalls).toEqual([
			["launchctl", ["kickstart", "-k", "gui/501/io.github.yocontra.pulsar"]],
		]);

		const sysdCalls: Array<[string, string[]]> = [];
		expect(
			await restartService(makeEnv("linux", "systemd", sysdCalls)),
		).toEqual({
			ok: true,
			why: "",
		});
		expect(sysdCalls).toEqual([
			["systemctl", ["--user", "restart", "pulsar.service"]],
		]);

		const winCalls: Array<[string, string[]]> = [];
		expect(
			await restartService(makeEnv("win32", "schtasks", winCalls)),
		).toEqual({
			ok: true,
			why: "",
		});
		expect(winCalls).toEqual([
			["schtasks", ["/End", "/TN", "Pulsar"]],
			["schtasks", ["/Run", "/TN", "Pulsar"]],
		]);

		expect(await restartService(makeEnv("darwin", null, []))).toEqual({
			ok: false,
			why: "no service installed",
		});
	});
});

describe("parseTailscaleState", () => {
	test("filters out synthetic Tailscale Funnel ingress peers", () => {
		const parsed = parseTailscaleState({
			BackendState: "Running",
			Version: "1.106.7",
			Self: {
				DNSName: "mac.tail123.ts.net.",
				HostName: "mac",
				TailscaleIPs: ["100.64.0.1"],
				UserID: 1,
			},
			CurrentTailnet: { MagicDNSEnabled: true },
			User: { "1": { LoginName: "user@example.com" } },
			Peer: {
				ingress1: {
					HostName: "funnel-ingress-node",
					DNSName: "",
					OS: "",
					Online: true,
					Tags: ["tag:ingress"],
					ShareeNode: true,
				},
				ingress2: {
					HostName: "edge-relay",
					DNSName: "",
					OS: "",
					Online: true,
					Tags: ["tag:ingress"],
				},
				iphone: {
					HostName: "iphone194",
					DNSName: "iphone194.tail123.ts.net.",
					OS: "iOS",
					Online: true,
					UserID: 1,
				},
				mini: {
					HostName: "docker-mac-mini",
					DNSName: "docker-mac-mini.tail123.ts.net.",
					OS: "macOS",
					Online: false,
					UserID: 1,
				},
			},
		});
		expect(parsed.kind).toBe("running");
		if (parsed.kind !== "running") return;
		expect(parsed.peers.map((p) => p.name)).toEqual([
			"docker-mac-mini",
			"iphone194",
		]);
	});
});
