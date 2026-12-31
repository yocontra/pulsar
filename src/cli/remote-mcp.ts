import {
	DEFAULT_REMOTE_MCP_PORT,
	FUNNEL_PRIVATE_RELAY_HINT,
	meshIsOn,
	readSettings,
	remoteMcpConfig,
	writeSettings,
} from "../net/config.ts";
import { runTailscale } from "../net/identity.ts";
import {
	copyToClipboard,
	disableFunnelIfOwned,
	enableFunnel,
	openBrowserUrl,
	probeRemoteMcpHealth,
	REMOTE_MCP_CONNECTORS,
	resolveConnectorAlias,
	waitForLocalHealth,
} from "../remote-mcp/setup.ts";
import { REMOTE_MCP_HARNESSES } from "../remote-mcp/tokens.ts";
import { readTailscale, tailscaleFix } from "../setup/mesh.ts";
import {
	restartService,
	serviceEnv,
	serviceInstalled,
} from "../setup/service.ts";
import { withDaemonClient } from "../setup/shared.ts";
import { style } from "../style.ts";
import {
	BOOL,
	cliParse,
	failUsage,
	operatorClient,
	runningClient,
	STR,
	withOperatorClient,
} from "./shared.ts";

function printJson(value: unknown) {
	console.log(JSON.stringify(value, null, 2));
}

function parsePort(raw: string | undefined): number | undefined {
	if (raw === undefined) return undefined;
	const value = Number(raw);
	if (!Number.isInteger(value) || value < 1 || value > 65535) {
		failUsage(
			"remote-mcp",
			`Invalid port "${raw}". Choose an integer between 1 and 65535.`,
		);
	}
	return value;
}

function isTailscaleHost(origin: string | undefined): boolean {
	if (!origin) return true;
	try {
		return /\.ts\.net$/i.test(new URL(origin).hostname);
	} catch {
		return false;
	}
}

function mcpEndpointUrl(publicUrl?: string): string {
	return publicUrl
		? `${publicUrl.replace(/\/+$/, "")}/mcp`
		: "https://<your-tailscale-host>/mcp";
}

function printExposeHint(port: number, publicUrl?: string) {
	console.log("");
	console.log(style.dim("Expose over HTTPS with Tailscale Funnel:"));
	console.log(`  tailscale funnel --bg ${port}`);
	console.log(
		style.dim(
			"Add this custom MCP URL in Claude Duet, ChatGPT Dot, Grok Bots, Meta Muse, or Gemini:",
		),
	);
	console.log(`  URL: ${mcpEndpointUrl(publicUrl)}`);
}

const TOKEN_FLAGS = {
	name: STR,
	harness: STR,
	tag: { type: "string", multiple: true },
	"webhook-url": STR,
	"webhook-secret": STR,
	"allow-manage": BOOL,
	"allow-inspect-files": BOOL,
	json: BOOL,
} as const;

const CONNECT_FLAGS = {
	name: STR,
	tag: { type: "string", multiple: true },
	"webhook-url": STR,
	"webhook-secret": STR,
	"allow-manage": BOOL,
	"allow-inspect-files": BOOL,
	"no-open": BOOL,
	json: BOOL,
} as const;

/** The flags win, then the values of an earlier `enable`, then the defaults. */
export function bridgeTarget(
	flags: { port?: number; publicUrl?: string },
	saved: { port?: number; publicUrl?: string } | undefined,
	tailscaleName: string | null,
): { port: number; publicUrl?: string; ownProxy: boolean } {
	const port = flags.port ?? saved?.port ?? DEFAULT_REMOTE_MCP_PORT;
	const own = isTailscaleHost(saved?.publicUrl) ? undefined : saved?.publicUrl;
	const publicUrl =
		flags.publicUrl ??
		own ??
		(tailscaleName ? `https://${tailscaleName}` : saved?.publicUrl);
	return {
		port,
		...(publicUrl ? { publicUrl } : {}),
		ownProxy: !isTailscaleHost(publicUrl),
	};
}

async function restartDaemonForBridge(): Promise<{
	restarted: boolean;
	detail: string;
}> {
	if (serviceInstalled()) {
		const res = await restartService(serviceEnv());
		return {
			restarted: res.ok,
			detail: res.ok ? "restarted background service" : res.why,
		};
	}
	const existing = await runningClient();
	existing?.close();
	const why = existing && (await stopDaemon());
	if (why) return { restarted: false, detail: why };
	// The daemon that stopped can still hold the start stamp: try once more.
	const { SPAWN_GAP_MS } = await import("../client.ts");
	let detail = "";
	for (let attempt = 0; attempt < 2; attempt++) {
		if (attempt) await sleep(SPAWN_GAP_MS);
		try {
			(await operatorClient(true)).close();
			return { restarted: true, detail: "started daemon" };
		} catch (err) {
			detail = (err as Error).message;
		}
	}
	return { restarted: false, detail };
}

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

/** Stops an on-demand daemon and waits for its exit; returns why it did not. */
async function stopDaemon(): Promise<string | null> {
	let pid: number | undefined;
	try {
		pid = await withDaemonClient(async (client) => {
			const status = await client.call<{ pid?: number }>("status");
			await client.call("shutdown", {});
			return status.pid;
		});
	} catch (err) {
		return (err as Error).message;
	}
	if (!pid) return null;
	// The socket stays open until the end of the shutdown.
	for (const end = Date.now() + 10_000; Date.now() < end; await sleep(100)) {
		try {
			process.kill(pid, 0);
		} catch {
			return null;
		}
	}
	return `the old daemon (pid ${pid}) did not stop`;
}

function resolveHarnessFlag(raw: string | undefined): string | undefined {
	if (!raw) return undefined;
	return resolveConnectorAlias(raw) ?? raw;
}

export async function runRemoteMcpCommand(args: string[]): Promise<void> {
	const [sub = "status", ...rest] = args;
	if (sub === "status") {
		const { values } = cliParse(rest, { json: BOOL }, false, false);
		const cfg = remoteMcpConfig(process.env, readSettings());
		const health = await probeRemoteMcpHealth(cfg);
		if (values.json) return printJson({ config: cfg, health });
		if (!cfg.enabled) {
			console.log(`! Remote MCP bridge disabled (default port ${cfg.port})`);
			console.log(style.dim("  Run: pulsar remote-mcp enable"));
			return;
		}
		console.log(
			`✓ Config: enabled on http://127.0.0.1:${cfg.port}/mcp${cfg.publicUrl ? ` (${cfg.publicUrl})` : ""}`,
		);
		console.log(
			health.localOk
				? `✓ Local bridge: listening on http://127.0.0.1:${cfg.port}/health`
				: `✗ Local bridge: unreachable (${health.localError ?? "down"})`,
		);
		if (health.tailscale.kind !== "running") {
			console.log(
				`! Tailscale: ${health.tailscale.fix ?? health.tailscale.kind}`,
			);
		} else if (health.funnel.active) {
			console.log(
				`✓ Tailscale Funnel: active (${health.funnel.publicUrl ?? health.publicUrl}/mcp)`,
			);
		} else {
			console.log(
				`! Tailscale Funnel: not routing port ${cfg.port} (run \`pulsar remote-mcp enable\`)`,
			);
		}
		if (health.publicUrl && health.publicOk !== null) {
			const ok = health.publicOk && health.publicOAuthOk !== false;
			console.log(
				ok
					? `✓ Public HTTPS & OAuth metadata: ${health.publicUrl}/mcp`
					: `✗ Public HTTPS check failed (${health.publicError ?? "unreachable"})`,
			);
		}
		if (!health.localOk || (health.publicOk === false && health.publicUrl)) {
			console.log(style.dim("  Fix: pulsar remote-mcp enable"));
		}
		return;
	}
	if (sub === "enable" || sub === "setup") {
		const { values } = cliParse(
			rest,
			{
				port: STR,
				"public-url": STR,
				"no-funnel": BOOL,
				"no-restart": BOOL,
				"no-open": BOOL,
				"no-wait": BOOL,
				json: BOOL,
			},
			false,
			false,
		);
		const flagPort = parsePort(values.port);
		let flagUrl: string | undefined;
		if (values["public-url"]) {
			try {
				const parsed = new URL(values["public-url"]);
				if (parsed.protocol !== "https:")
					throw new Error("public-url must use https://");
				flagUrl = parsed.origin;
			} catch {
				failUsage(
					"remote-mcp",
					`Invalid --public-url "${values["public-url"]}". Use an https:// origin.`,
				);
			}
		}

		const ts = await readTailscale(runTailscale);
		const target = bridgeTarget(
			{ port: flagPort, publicUrl: flagUrl },
			readSettings().remoteMcp,
			ts.kind === "running" ? ts.self.dnsName : null,
		);
		const { port } = target;
		let { publicUrl } = target;

		writeSettings({
			remoteMcp: {
				enabled: true,
				port,
				...(publicUrl ? { publicUrl } : {}),
			},
		});

		const log = (msg: string) => {
			if (!values.json) console.log(msg);
		};

		let localOk = false;
		let restartNote = "skipped";
		if (!values["no-restart"]) {
			const restarted = await restartDaemonForBridge();
			restartNote = restarted.detail;
			localOk = await waitForLocalHealth(port);
			if (localOk) {
				log(`✓ Bridge listening on http://127.0.0.1:${port}/mcp`);
			} else {
				log(
					`! Bridge did not answer on http://127.0.0.1:${port}/health (${restartNote})`,
				);
			}
		} else {
			localOk = await waitForLocalHealth(port, { timeoutMs: 800 });
			log(
				localOk
					? `✓ Bridge listening on http://127.0.0.1:${port}/mcp`
					: `! Enabled in settings; restart the Pulsar daemon to bind port ${port}.`,
			);
		}

		let funnelResult: Awaited<ReturnType<typeof enableFunnel>> | null = null;
		let publicReady = false;
		if (!values["no-funnel"] && !target.ownProxy) {
			if (ts.kind !== "running") {
				const fix = tailscaleFix(ts, process.platform);
				if (fix) log(`! ${fix}`);
			} else {
				const waitForApproval =
					values["no-wait"] !== true && process.stdin.isTTY === true;
				funnelResult = await enableFunnel(port, {
					wait: waitForApproval,
					onApprovalUrl: (url) => {
						log("");
						log("Tailscale Funnel needs approval on your tailnet:");
						log(`  ${url}`);
						if (!values["no-open"]) {
							void openBrowserUrl(url);
							log(style.dim("  (opened in your browser)"));
						}
					},
				});
				if (funnelResult.ok) {
					const resolvedUrl = (
						publicUrl ??
						funnelResult.publicUrl ??
						`https://${ts.self.dnsName}`
					).replace(/\/+$/, "");
					publicUrl = resolvedUrl;
					const health = await probeRemoteMcpHealth(
						{ enabled: true, port, publicUrl },
						{ timeoutMs: 5000 },
					);
					publicReady =
						health.publicOk === true && health.publicOAuthOk === true;
					log(
						publicReady
							? `✓ Public HTTPS ready: ${resolvedUrl}/mcp`
							: `! Funnel active at ${resolvedUrl}/mcp (public check: ${health.publicError ?? "pending"})`,
					);
				} else if (funnelResult.approvalUrl) {
					log("");
					log(`After approving Funnel, re-run: pulsar remote-mcp enable`);
				} else if (funnelResult.detail) {
					log(`! Tailscale Funnel failed: ${funnelResult.detail}`);
				}
			}
		}

		if (values.json) {
			return printJson({
				enabled: true,
				port,
				publicUrl: publicUrl ?? null,
				localOk,
				restart: restartNote,
				funnel: funnelResult,
				publicReady,
			});
		}

		if (funnelResult?.ok && meshIsOn()) {
			console.log("");
			console.log(style.dim(FUNNEL_PRIVATE_RELAY_HINT));
		}
		console.log("");
		console.log(
			"Next: pulsar remote-mcp connect claude-duet   (or grok-bot, chatgpt-dot, muse-agent, gemini-agent)",
		);
		return;
	}
	if (sub === "connect") {
		const [target, ...tail] = rest;
		const { values } = cliParse(tail, CONNECT_FLAGS, false, false);
		const harness = target ? resolveConnectorAlias(target) : null;
		if (!harness) {
			failUsage(
				"remote-mcp",
				`Specify a connector target: ${REMOTE_MCP_HARNESSES.join(", ")} (aliases: duet, grok, dot, muse, gemini)`,
			);
		}
		const spec = REMOTE_MCP_CONNECTORS[harness];
		const cfg = remoteMcpConfig(process.env, readSettings());
		if (!cfg.enabled) {
			console.error(
				"Remote MCP bridge is disabled. Run `pulsar remote-mcp enable` first.",
			);
			process.exitCode = 1;
			return;
		}
		const localOk = await waitForLocalHealth(cfg.port, { timeoutMs: 1500 });
		if (!localOk) {
			console.error(
				`Remote MCP bridge is not listening on 127.0.0.1:${cfg.port}. Run \`pulsar remote-mcp enable\`.`,
			);
			process.exitCode = 1;
			return;
		}
		const name = values.name ?? spec.defaultName;
		const res = await withOperatorClient((c) =>
			c.call<{
				id: string;
				code: string;
				name: string;
				harness: string;
				expiresAt: number;
			}>("remote_mcp.pair", {
				name,
				harness,
				tags: values.tag,
				allowManage: values["allow-manage"] === true,
				allowInspectFiles: values["allow-inspect-files"] === true,
				webhookUrl: values["webhook-url"],
				webhookSecret: values["webhook-secret"],
			}),
		);
		const mcpUrl = mcpEndpointUrl(cfg.publicUrl);
		if (values.json) {
			return printJson({ ...res, mcpUrl, connectorUrl: spec.url });
		}
		const copied = await copyToClipboard(mcpUrl);
		console.log(
			`Pairing ${spec.label} as "${res.name}" (valid 10 minutes, single use):`,
		);
		console.log("");
		console.log(
			`  MCP URL:      ${mcpUrl}${copied ? "  (copied to clipboard)" : ""}`,
		);
		console.log(`  Pairing code: ${res.code}`);
		console.log("");
		console.log(`  ${spec.steps}`);
		if (spec.url && !values["no-open"]) {
			const opened = await openBrowserUrl(spec.url);
			if (opened) {
				console.log(style.dim(`  Opened ${spec.url}`));
			} else {
				console.log(style.dim(`  Open: ${spec.url}`));
			}
		} else if (spec.url) {
			console.log(style.dim(`  URL: ${spec.url}`));
		}
		return;
	}
	if (sub === "disable") {
		const { values } = cliParse(
			rest,
			{ "no-restart": BOOL, "no-funnel": BOOL },
			false,
			false,
		);
		const cfg = remoteMcpConfig(process.env, readSettings());
		const existing = readSettings().remoteMcp;
		writeSettings({
			remoteMcp: {
				enabled: false,
				...(existing?.port ? { port: existing.port } : {}),
				...(existing?.publicUrl ? { publicUrl: existing.publicUrl } : {}),
			},
		});
		console.log("Disabled Remote MCP bridge.");
		if (!values["no-funnel"]) {
			const funnel = await disableFunnelIfOwned(cfg.port);
			if (funnel.action === "reset") {
				console.log("✓ Reset Tailscale Funnel.");
			} else if (funnel.action === "skipped") {
				console.log(
					`! Kept Tailscale Funnel (${funnel.reason ?? "other routes active"}).`,
				);
			} else if (funnel.action === "failed") {
				console.log(`! Could not reset Tailscale Funnel: ${funnel.reason}`);
			}
		}
		const stays = "The bridge stays active until the daemon restarts";
		if (!values["no-restart"] && serviceInstalled()) {
			const restarted = await restartService(serviceEnv());
			console.log(
				restarted.ok
					? "✓ Restarted background service."
					: `! Could not restart background service: ${restarted.why}. ${stays}.`,
			);
			return;
		}
		const running = await runningClient();
		if (!running) return;
		running.close();
		if (values["no-restart"]) {
			console.log(`! ${stays}.`);
			return;
		}
		const restarted = await restartDaemonForBridge();
		console.log(
			restarted.restarted
				? "✓ Restarted the daemon."
				: `! Could not restart the daemon: ${restarted.detail}. If it still runs, the bridge stays active until it stops.`,
		);
		return;
	}
	if (sub === "pair") {
		const { values } = cliParse(rest, TOKEN_FLAGS, false, false);
		const harness = resolveHarnessFlag(values.harness);
		const name = values.name ?? harness;
		if (!name) {
			failUsage(
				"remote-mcp",
				`Specify --name <name> [--harness <${REMOTE_MCP_HARNESSES.join("|")}>]`,
			);
		}
		const res = await withOperatorClient((c) =>
			c.call<{
				id: string;
				code: string;
				name: string;
				harness: string;
				expiresAt: number;
			}>("remote_mcp.pair", {
				name,
				harness,
				tags: values.tag,
				allowManage: values["allow-manage"] === true,
				allowInspectFiles: values["allow-inspect-files"] === true,
				webhookUrl: values["webhook-url"],
				webhookSecret: values["webhook-secret"],
			}),
		);
		if (values.json) return printJson(res);
		const cfg = remoteMcpConfig(process.env, readSettings());
		console.log(
			`Pairing code for "${res.name}" (${res.harness}), valid for 10 minutes (single use):`,
		);
		console.log("");
		console.log(`  ${res.code}`);
		printExposeHint(cfg.port, cfg.publicUrl);
		console.log("  Auth: OAuth (enter the pairing code when prompted)");
		return;
	}
	if (sub === "token") {
		const [action = "list", ...tail] = rest;
		if (action === "list") {
			const { values } = cliParse(tail, { json: BOOL }, false, false);
			const res = await withOperatorClient((c) =>
				c.call<{
					tokens: Array<{
						id: string;
						name: string;
						harness: string;
						tags: string[];
						allowManage: boolean;
						allowInspectFiles: boolean;
						hasWebhook: boolean;
						webhookHost?: string;
						oauth: boolean;
						lastUsedAt: number | null;
					}>;
				}>("remote_mcp.list", {}),
			);
			if (values.json) return printJson(res.tokens);
			if (!res.tokens.length) {
				console.log("No Remote MCP tokens configured.");
				return;
			}
			for (const t of res.tokens) {
				const scopes = [
					...(t.allowManage ? ["manage"] : []),
					...(t.allowInspectFiles ? ["inspect-files"] : []),
				];
				const extras = [
					t.harness,
					t.oauth ? "oauth" : "bearer",
					scopes.length ? `scopes:${scopes.join(",")}` : "inbox-peer",
					t.hasWebhook ? `webhook:${t.webhookHost ?? "on"}` : null,
				]
					.filter(Boolean)
					.join(" · ");
				console.log(`${t.id}  ${t.name}  (${extras})`);
			}
			return;
		}
		if (action === "create") {
			const { values } = cliParse(tail, TOKEN_FLAGS, false, false);
			const harness = resolveHarnessFlag(values.harness);
			if (!values.name) {
				failUsage(
					"remote-mcp",
					`Specify --name <name> [--harness <${REMOTE_MCP_HARNESSES.join("|")}>]`,
				);
			}
			const res = await withOperatorClient((c) =>
				c.call<{
					record: { id: string; name: string; harness: string };
					token: string;
				}>("remote_mcp.create", {
					name: values.name,
					harness,
					tags: values.tag,
					allowManage: values["allow-manage"] === true,
					allowInspectFiles: values["allow-inspect-files"] === true,
					webhookUrl: values["webhook-url"],
					webhookSecret: values["webhook-secret"],
				}),
			);
			if (values.json) return printJson(res);
			const cfg = remoteMcpConfig(process.env, readSettings());
			console.log(
				`Created Remote MCP token ${res.record.id} for "${res.record.name}" (${res.record.harness}).`,
			);
			console.log("");
			console.log(`Token (save now — shown once): ${res.token}`);
			printExposeHint(cfg.port, cfg.publicUrl);
			console.log("  Auth: Authorization: Bearer <token>");
			return;
		}
		if (action === "revoke") {
			const [target] = tail;
			if (!target) {
				failUsage("remote-mcp", "Specify a token id or name to revoke.");
			}
			const res = await withOperatorClient((c) =>
				c.call<{ revoked: string | null }>("remote_mcp.revoke", {
					idOrName: target,
				}),
			);
			if (!res.revoked) {
				console.error(`No Remote MCP token matching "${target}".`);
				process.exitCode = 1;
				return;
			}
			console.log(`Revoked Remote MCP token ${res.revoked}.`);
			return;
		}
		failUsage(
			"remote-mcp",
			"Usage: pulsar remote-mcp token <list|create|revoke> [options]",
		);
	}
	failUsage(
		"remote-mcp",
		"Usage: pulsar remote-mcp <enable|connect|status|pair|token|disable>",
	);
}
