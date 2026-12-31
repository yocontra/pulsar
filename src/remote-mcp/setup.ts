import { spawn } from "node:child_process";
import { TAILSCALE_BINS } from "../machine.ts";
import type { RemoteMcpConfig } from "../net/config.ts";
import { runTailscale, type TailscaleRunner } from "../net/identity.ts";
import {
	readTailscale,
	type TailscaleState,
	tailscaleFix,
} from "../setup/mesh.ts";
import { REMOTE_MCP_HARNESSES, type RemoteMcpHarness } from "./tokens.ts";

export interface ConnectorSpec {
	label: string;
	defaultName: string;
	url: string | null;
	steps: string;
}

export const REMOTE_MCP_CONNECTORS: Record<RemoteMcpHarness, ConnectorSpec> = {
	"claude-duet": {
		label: "Claude Duet",
		defaultName: "claude-duet",
		url: "https://claude.ai/customize/connectors",
		steps:
			"Click 'Add custom connector', paste the MCP URL, choose OAuth, and enter the pairing code.",
	},
	"grok-bot": {
		label: "Grok Bots",
		defaultName: "grok-bot",
		url: "https://grok.com/connectors",
		steps:
			"Click 'Add MCP server', paste the MCP URL, choose OAuth (or Bearer token), and enter the pairing code.",
	},
	"chatgpt-dot": {
		label: "ChatGPT Dot",
		defaultName: "chatgpt-dot",
		url: "https://chatgpt.com/#settings/Connectors",
		steps:
			"Add a custom MCP connector with the MCP URL and OAuth, then enter the pairing code.",
	},
	"muse-agent": {
		label: "Meta Muse Agents",
		defaultName: "muse-agent",
		url: null,
		steps:
			"Add the MCP URL in Muse Agent MCP connectors with OAuth, then enter the pairing code.",
	},
	"gemini-agent": {
		label: "Gemini Agent",
		defaultName: "gemini-agent",
		url: null,
		steps:
			"Add the MCP URL in Gemini Connected Apps / MCP with OAuth, then enter the pairing code.",
	},
	"cloud-mcp": {
		label: "Cloud MCP",
		defaultName: "cloud-mcp",
		url: null,
		steps:
			"Configure the MCP URL with Streamable HTTP + OAuth 2.1, then enter the pairing code.",
	},
};

const CONNECTOR_ALIASES: Record<string, RemoteMcpHarness> = {
	duet: "claude-duet",
	claude: "claude-duet",
	grok: "grok-bot",
	xai: "grok-bot",
	chatgpt: "chatgpt-dot",
	dot: "chatgpt-dot",
	muse: "muse-agent",
	gemini: "gemini-agent",
	mcp: "cloud-mcp",
	cloud: "cloud-mcp",
};

const HARNESS_SET: ReadonlySet<string> = new Set(REMOTE_MCP_HARNESSES);

export function resolveConnectorAlias(raw: string): RemoteMcpHarness | null {
	const key = raw.trim().toLowerCase();
	if (!key) return null;
	if (HARNESS_SET.has(key)) return key as RemoteMcpHarness;
	return CONNECTOR_ALIASES[key] ?? null;
}

export function extractFunnelEnableUrl(text: string): string | null {
	const m = /https:\/\/login\.tailscale\.com\/f\/funnel[^\s]+/.exec(text);
	if (!m) return null;
	return m[0].replace(/[),.;:'"]+$/, "");
}

export interface FunnelStatus {
	active: boolean;
	publicUrl: string | null;
	/** Every other serve or Funnel route. A Funnel reset deletes these too. */
	otherTargets: string[];
}

function isLoopbackProxyForPort(proxy: string, port: number): boolean {
	try {
		const u = new URL(proxy);
		const host = u.hostname.replace(/^\[|\]$/g, "").toLowerCase();
		const isLoopback =
			host === "127.0.0.1" || host === "localhost" || host === "::1";
		if (!isLoopback) return false;
		const proxyPort = u.port
			? Number(u.port)
			: u.protocol === "https:"
				? 443
				: 80;
		return proxyPort === port;
	} catch {
		return false;
	}
}

export function parseFunnelStatus(raw: string, port: number): FunnelStatus {
	const trimmed = raw.trim();
	if (!trimmed) return { active: false, publicUrl: null, otherTargets: [] };
	try {
		const data = JSON.parse(trimmed) as {
			AllowFunnel?: Record<string, boolean>;
			Web?: Record<
				string,
				{
					Handlers?: Record<
						string,
						{ Proxy?: string; Path?: string; Text?: string }
					>;
				}
			>;
			TCP?: Record<string, { TCPForward?: string }>;
			Services?: Record<string, unknown>;
			Foreground?: Record<string, unknown>;
		};
		if (
			data &&
			typeof data === "object" &&
			("Web" in data || "AllowFunnel" in data)
		) {
			const allow = data.AllowFunnel ?? {};
			const web = data.Web ?? {};
			let active = false;
			let publicUrl: string | null = null;
			const otherTargets: string[] = [];
			for (const [hostKey, site] of Object.entries(web)) {
				for (const [path, handler] of Object.entries(site?.Handlers ?? {})) {
					const proxy = handler?.Proxy;
					if (!proxy) {
						otherTargets.push(handler?.Path ?? `${hostKey}${path}`);
					} else if (
						allow[hostKey] === true &&
						isLoopbackProxyForPort(proxy, port)
					) {
						active = true;
						if (!publicUrl) {
							publicUrl = `https://${hostKey.replace(/:443$/, "")}`;
						}
					} else {
						otherTargets.push(proxy);
					}
				}
			}
			for (const tcp of Object.values(data.TCP ?? {}))
				if (tcp?.TCPForward) otherTargets.push(tcp.TCPForward);
			otherTargets.push(
				...Object.keys(data.Services ?? {}),
				...Object.keys(data.Foreground ?? {}),
			);
			return { active, publicUrl, otherTargets };
		}
	} catch {
		// Fall through to plain-text parsing.
	}

	let active = false;
	let publicUrl: string | null = null;
	const otherTargets: string[] = [];
	let currentHost: string | null = null;
	let currentFunnelOn = false;
	for (const line of trimmed.split(/\r?\n/)) {
		const hostMatch = /^(https:\/\/[^\s(]+)(.*)$/.exec(line.trim());
		if (hostMatch) {
			currentHost = hostMatch[1]!.replace(/\/+$/, "");
			currentFunnelOn = /\(funnel on\)/i.test(hostMatch[2] ?? "");
			continue;
		}
		const route = /^\|--\s+(.+)$/.exec(line.trim())?.[1];
		if (!route) continue;
		const proxy = /proxy\s+(\S+)/i.exec(route)?.[1] ?? route;
		if (currentFunnelOn && currentHost && isLoopbackProxyForPort(proxy, port)) {
			active = true;
			if (!publicUrl) publicUrl = currentHost;
		} else {
			otherTargets.push(proxy);
		}
	}
	return { active, publicUrl, otherTargets };
}

export interface RemoteMcpHealth {
	localOk: boolean;
	localError?: string;
	tailscale: {
		kind: TailscaleState["kind"];
		dnsName: string | null;
		fix: string | null;
	};
	funnel: FunnelStatus;
	publicUrl: string | null;
	publicOk: boolean | null;
	publicOAuthOk: boolean | null;
	publicError?: string;
}

export type FetchLike = (
	input: string | URL | Request,
	init?: RequestInit,
) => Promise<Response>;

export interface ProbeOptions {
	fetchFn?: FetchLike;
	runTailscaleFn?: TailscaleRunner;
	timeoutMs?: number;
}

async function fetchJsonOk(
	fetchFn: FetchLike,
	url: string,
	timeoutMs: number,
	expectOkField = false,
): Promise<{ ok: boolean; error?: string }> {
	try {
		const res = await fetchFn(url, {
			signal: AbortSignal.timeout(timeoutMs),
		});
		if (!res.ok) return { ok: false, error: `HTTP ${res.status}` };
		if (expectOkField) {
			const body = (await res.json()) as { ok?: unknown };
			if (body?.ok !== true) return { ok: false, error: "unexpected response" };
		}
		return { ok: true };
	} catch (err) {
		return { ok: false, error: (err as Error).message };
	}
}

export async function readFunnelStatus(
	port: number,
	runTailscaleFn: TailscaleRunner = runTailscale,
): Promise<FunnelStatus> {
	const json = await runTailscaleFn(["funnel", "status", "--json"], 5000);
	if (json.ok && json.stdout.trim()) {
		return parseFunnelStatus(json.stdout, port);
	}
	const text = await runTailscaleFn(["funnel", "status"], 5000);
	if (text.ok && text.stdout.trim()) {
		return parseFunnelStatus(text.stdout, port);
	}
	return { active: false, publicUrl: null, otherTargets: [] };
}

export async function probeRemoteMcpHealth(
	cfg: RemoteMcpConfig,
	opts: ProbeOptions = {},
): Promise<RemoteMcpHealth> {
	const fetchFn = opts.fetchFn ?? fetch;
	const runTs = opts.runTailscaleFn ?? runTailscale;
	const timeoutMs = opts.timeoutMs ?? 3000;

	const local = await fetchJsonOk(
		fetchFn,
		`http://127.0.0.1:${cfg.port}/health`,
		timeoutMs,
		true,
	);
	const ts = await readTailscale(runTs);
	const dnsName = ts.kind === "running" ? ts.self.dnsName : null;
	const funnel =
		ts.kind === "running"
			? await readFunnelStatus(cfg.port, runTs)
			: { active: false, publicUrl: null, otherTargets: [] };

	const publicUrl =
		(
			cfg.publicUrl ??
			funnel.publicUrl ??
			(dnsName ? `https://${dnsName}` : null)
		)?.replace(/\/+$/, "") ?? null;

	let publicOk: boolean | null = null;
	let publicOAuthOk: boolean | null = null;
	let publicError: string | undefined;

	if (publicUrl && (funnel.active || cfg.publicUrl)) {
		const pubHealth = await fetchJsonOk(
			fetchFn,
			`${publicUrl}/health`,
			timeoutMs,
			true,
		);
		publicOk = pubHealth.ok;
		if (!pubHealth.ok) publicError = pubHealth.error;
		const pubMeta = await fetchJsonOk(
			fetchFn,
			`${publicUrl}/.well-known/oauth-protected-resource`,
			timeoutMs,
			false,
		);
		publicOAuthOk = pubMeta.ok;
		if (!publicError && !pubMeta.ok) publicError = pubMeta.error;
	}

	return {
		localOk: local.ok,
		...(local.error ? { localError: local.error } : {}),
		tailscale: {
			kind: ts.kind,
			dnsName,
			fix: tailscaleFix(ts, process.platform),
		},
		funnel,
		publicUrl,
		publicOk,
		publicOAuthOk,
		...(publicError ? { publicError } : {}),
	};
}

export async function waitForLocalHealth(
	port: number,
	opts: {
		fetchFn?: FetchLike;
		timeoutMs?: number;
		intervalMs?: number;
	} = {},
): Promise<boolean> {
	const fetchFn = opts.fetchFn ?? fetch;
	const timeoutMs = opts.timeoutMs ?? 5000;
	const intervalMs = opts.intervalMs ?? 200;
	const deadline = Date.now() + timeoutMs;
	for (;;) {
		const res = await fetchJsonOk(
			fetchFn,
			`http://127.0.0.1:${port}/health`,
			Math.min(1000, timeoutMs),
			true,
		);
		if (res.ok) return true;
		if (Date.now() >= deadline) return false;
		await new Promise((r) => setTimeout(r, intervalMs));
	}
}

export interface EnableFunnelResult {
	ok: boolean;
	alreadyActive: boolean;
	timedOut: boolean;
	publicUrl: string | null;
	approvalUrl: string | null;
	detail?: string;
}

export async function enableFunnel(
	port: number,
	opts: {
		wait?: boolean;
		timeoutMs?: number;
		runTailscaleFn?: TailscaleRunner;
		onApprovalUrl?: (url: string) => void;
	} = {},
): Promise<EnableFunnelResult> {
	const runTs = opts.runTailscaleFn ?? runTailscale;
	const existing = await readFunnelStatus(port, runTs);
	if (existing.active) {
		return {
			ok: true,
			alreadyActive: true,
			timedOut: false,
			publicUrl: existing.publicUrl,
			approvalUrl: null,
		};
	}

	const timeoutMs = opts.timeoutMs ?? (opts.wait === false ? 12_000 : 180_000);
	const bins = [...TAILSCALE_BINS];
	const lastError = "tailscale not found";

	for (const bin of bins) {
		const result = await new Promise<EnableFunnelResult | "enoent">(
			(resolve) => {
				let output = "";
				let approvalUrl: string | null = null;
				let settled = false;
				let timedOut = false;

				let child: ReturnType<typeof spawn>;
				try {
					child = spawn(bin, ["funnel", "--bg", String(port)], {
						stdio: ["ignore", "pipe", "pipe"],
					});
				} catch (err) {
					if ((err as NodeJS.ErrnoException).code === "ENOENT") {
						resolve("enoent");
						return;
					}
					resolve({
						ok: false,
						alreadyActive: false,
						timedOut: false,
						publicUrl: null,
						approvalUrl: null,
						detail: (err as Error).message,
					});
					return;
				}

				const timer = setTimeout(() => {
					timedOut = true;
					try {
						child.kill("SIGTERM");
					} catch {}
				}, timeoutMs);

				const onChunk = (chunk: Buffer | string) => {
					const text = String(chunk);
					output += text;
					if (!approvalUrl) {
						const found = extractFunnelEnableUrl(output);
						if (found) {
							approvalUrl = found;
							opts.onApprovalUrl?.(found);
						}
					}
				};

				child.stdout?.on("data", onChunk);
				child.stderr?.on("data", onChunk);
				child.on("error", (err) => {
					if (settled) return;
					settled = true;
					clearTimeout(timer);
					if ((err as NodeJS.ErrnoException).code === "ENOENT") {
						resolve("enoent");
						return;
					}
					resolve({
						ok: false,
						alreadyActive: false,
						timedOut,
						publicUrl: null,
						approvalUrl,
						detail: err.message,
					});
				});
				child.on("close", (code) => {
					if (settled) return;
					settled = true;
					clearTimeout(timer);
					if (code === 0 && !timedOut) {
						resolve({
							ok: true,
							alreadyActive: false,
							timedOut: false,
							publicUrl: null,
							approvalUrl,
						});
						return;
					}
					const detail = output
						.trim()
						.split(/\r?\n/)
						.filter(Boolean)
						.slice(-3)
						.join(" ")
						.slice(0, 300);
					resolve({
						ok: false,
						alreadyActive: false,
						timedOut,
						publicUrl: null,
						approvalUrl,
						...(detail ? { detail } : {}),
					});
				});
			},
		);

		if (result === "enoent") continue;
		if (result.ok) {
			const updated = await readFunnelStatus(port, runTs);
			return { ...result, publicUrl: updated.publicUrl };
		}
		return result;
	}

	return {
		ok: false,
		alreadyActive: false,
		timedOut: false,
		publicUrl: null,
		approvalUrl: null,
		detail: lastError,
	};
}

export async function disableFunnelIfOwned(
	port: number,
	runTailscaleFn: TailscaleRunner = runTailscale,
): Promise<{
	action: "none" | "reset" | "skipped" | "failed";
	reason?: string;
}> {
	const status = await readFunnelStatus(port, runTailscaleFn);
	if (!status.active) return { action: "none" };
	if (status.otherTargets.length > 0) {
		return { action: "skipped", reason: "other Tailscale routes are active" };
	}
	const r = await runTailscaleFn(["funnel", "reset"], 10_000);
	return r.ok
		? { action: "reset" }
		: {
				action: "failed",
				reason: (r.stderr || r.stdout || "tailscale funnel reset failed")
					.trim()
					.slice(0, 200),
			};
}

export function openBrowserUrl(url: string): Promise<boolean> {
	return new Promise((resolve) => {
		try {
			const [cmd, args]: [string, string[]] =
				process.platform === "darwin"
					? ["open", [url]]
					: process.platform === "win32"
						? ["cmd", ["/c", "start", "", url]]
						: ["xdg-open", [url]];
			const child = spawn(cmd, args, { detached: true, stdio: "ignore" });
			child.once("error", () => resolve(false));
			child.once("spawn", () => resolve(true));
			child.unref();
		} catch {
			resolve(false);
		}
	});
}

function writeClipboard(
	cmd: string,
	args: string[],
	text: string,
): Promise<boolean> {
	return new Promise((resolve) => {
		try {
			const child = spawn(cmd, args, { stdio: ["pipe", "ignore", "ignore"] });
			let done = false;
			const finish = (ok: boolean) => {
				if (done) return;
				done = true;
				resolve(ok);
			};
			child.on("error", () => finish(false));
			child.on("close", (code) => finish(code === 0));
			child.stdin.on("error", () => finish(false));
			child.stdin.end(text);
		} catch {
			resolve(false);
		}
	});
}

export async function copyToClipboard(text: string): Promise<boolean> {
	if (process.platform === "darwin") return writeClipboard("pbcopy", [], text);
	if (process.platform === "win32") return writeClipboard("clip", [], text);
	if (await writeClipboard("wl-copy", [], text)) return true;
	return writeClipboard("xclip", ["-selection", "clipboard"], text);
}
