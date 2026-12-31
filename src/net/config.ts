import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { readFile } from "node:fs/promises";
import { join } from "node:path";
import type { DaemonClient } from "../client.ts";
import { stateDir } from "../paths.ts";
import { type AppStatus, PROTOCOL_VERSION } from "../types.ts";
import { type TailscaleSelf, tailscaleSelf } from "./identity.ts";

export const DEFAULT_PORT = 7337;
export const DEFAULT_REMOTE_MCP_PORT = 7338;
const DAEMON_URL_TIMEOUT_MS = 3_000;

export type RemoteConfig =
	| { mode: "off" }
	| { mode: "dev"; login: string; port: number }
	| { mode: "tailscale"; port: number };

export interface RemoteMcpConfig {
	enabled: boolean;
	port: number;
	publicUrl?: string;
}

export interface Settings {
	remote?: boolean;
	tls?: { cert: string; key: string; ca?: string };
	rpId?: string;
	remoteMcp?: { enabled?: boolean; port?: number; publicUrl?: string };
}

export function tlsSetting(
	settings: Settings,
): { cert: string; key: string; ca?: string } | null {
	const t = settings.tls;
	if (!t || typeof t.cert !== "string" || typeof t.key !== "string")
		return null;
	return {
		cert: t.cert,
		key: t.key,
		...(typeof t.ca === "string" && t.ca ? { ca: t.ca } : {}),
	};
}

function settingsPath() {
	return join(stateDir(), "settings.json");
}

function parseSettings(text: string): Settings {
	try {
		const raw = JSON.parse(text) as unknown;
		return raw && typeof raw === "object" ? (raw as Settings) : {};
	} catch {
		return {};
	}
}

export function readSettings(): Settings {
	try {
		// sync-ok: CLI only; the daemon uses readSettingsAsync
		return parseSettings(readFileSync(settingsPath(), "utf8"));
	} catch {
		return {};
	}
}

export async function readSettingsAsync(): Promise<Settings> {
	try {
		return parseSettings(await readFile(settingsPath(), "utf8"));
	} catch {
		return {};
	}
}

// A typo in a hand edit must stop the write: a merge into {} loses the rest.
function settingsForWrite(): Settings {
	let text: string;
	try {
		// sync-ok: CLI only
		text = readFileSync(settingsPath(), "utf8");
	} catch (e) {
		if ((e as NodeJS.ErrnoException).code === "ENOENT") return {};
		throw e;
	}
	if (!text.trim()) return {};
	let raw: unknown;
	try {
		raw = JSON.parse(text);
	} catch {}
	if (!raw || typeof raw !== "object" || Array.isArray(raw))
		throw new Error(
			`${settingsPath()} is not a valid JSON object; fix the file, then try again`,
		);
	return raw as Settings;
}

export function writeSettings(next: Settings) {
	const current = settingsForWrite();
	// sync-ok: CLI only
	mkdirSync(stateDir(), { recursive: true, mode: 0o700 });
	// sync-ok: CLI only
	writeFileSync(
		settingsPath(),
		`${JSON.stringify({ ...current, ...next }, null, "\t")}\n`,
		{ mode: 0o600 },
	);
}

export function envPort(env: NodeJS.ProcessEnv = process.env): number {
	const n = Number(env.PULSAR_HTTP_PORT);
	return Number.isInteger(n) && n > 0 && n < 65536 ? n : DEFAULT_PORT;
}

export function remoteConfig(
	env: NodeJS.ProcessEnv = process.env,
	settings: Settings = readSettings(),
): RemoteConfig {
	const dev = env.PULSAR_DEV_IDENTITY?.trim();
	if (dev) return { mode: "dev", login: dev, port: envPort(env) };
	const flag = env.PULSAR_REMOTE?.trim().toLowerCase();
	const on =
		flag === "1" || flag === "true" || flag === "on"
			? true
			: flag === "0" || flag === "false" || flag === "off"
				? false
				: settings.remote === true;
	return on ? { mode: "tailscale", port: envPort(env) } : { mode: "off" };
}

export function remoteMcpConfig(
	env: NodeJS.ProcessEnv = process.env,
	settings: Settings = readSettings(),
): RemoteMcpConfig {
	const flag = env.PULSAR_REMOTE_MCP?.trim().toLowerCase();
	const enabled =
		flag === "1" || flag === "true" || flag === "on"
			? true
			: flag === "0" || flag === "false" || flag === "off"
				? false
				: settings.remoteMcp?.enabled === true;
	const envPortRaw = Number(env.PULSAR_REMOTE_MCP_PORT);
	const settingPort = settings.remoteMcp?.port;
	const port =
		Number.isInteger(envPortRaw) && envPortRaw > 0 && envPortRaw < 65536
			? envPortRaw
			: typeof settingPort === "number" &&
					Number.isInteger(settingPort) &&
					settingPort > 0 &&
					settingPort < 65536
				? settingPort
				: DEFAULT_REMOTE_MCP_PORT;
	const envPublicUrl = env.PULSAR_REMOTE_MCP_PUBLIC_URL?.trim();
	const publicUrl = envPublicUrl || settings.remoteMcp?.publicUrl || undefined;
	return { enabled, port, ...(publicUrl ? { publicUrl } : {}) };
}

export function meshIsOn(): boolean {
	return remoteConfig().mode !== "off";
}

export const MESH_OFF = "the agent mesh is off; run `pulsar mesh on`";

export const FUNNEL_PRIVATE_RELAY_HINT =
	'iPhone Safari note: Tailscale Funnel publishes public DNS for this host. If the Pulsar app (:7337) loads blank on iOS, tap Page Menu -> "..." -> "Show IP Address" (disables iCloud Private Relay for this host). If it fails only away from home, turn off "Limit IP Address Tracking" in Settings -> Cellular -> Cellular Data Options; each Wi-Fi network has its own switch.';

export function tailnetUrl(dnsName: string, port: number): string {
	return `https://${dnsName}${port === 443 ? "" : `:${port}`}/`;
}

export async function appUrl(
	cfg: RemoteConfig = remoteConfig(),
	self: () => Promise<TailscaleSelf | null> = () => tailscaleSelf(),
): Promise<string | null> {
	if (cfg.mode === "off") return null;
	if (cfg.mode === "dev") return `http://127.0.0.1:${cfg.port}/`;
	const me = await self();
	return me ? tailnetUrl(me.dnsName, cfg.port) : null;
}

export async function appUrlOrReason(
	cfg: RemoteConfig = remoteConfig(),
	self: () => Promise<TailscaleSelf | null> = () => tailscaleSelf(),
	client?: DaemonClient | null,
): Promise<{ url: string } | { reason: string }> {
	if (cfg.mode === "off") return { reason: MESH_OFF };
	const url = (await servingAppUrl(client)) ?? (await appUrl(cfg, self));
	return url
		? { url }
		: {
				reason:
					"Tailscale has no name for this node (is it running and signed in?)",
			};
}

/**
 * Returns the live daemon's serving URL (local loopback `web` plugin OR remote
 * Tailscale `mesh` URL), falling back to remote config if the daemon is not running yet.
 */
export async function localOrRemoteAppUrl(
	client?: DaemonClient | null,
): Promise<{ url: string } | { reason: string }> {
	const live = await servingAppUrl(client);
	if (live) return { url: live };
	return appUrlOrReason(remoteConfig(), undefined, client);
}

async function servingAppUrl(
	client?: DaemonClient | null,
): Promise<string | null> {
	if (client === null) return null;
	const owned = client === undefined;
	try {
		if (!client) {
			const { DaemonClient } = await import("../client.ts");
			client = new DaemonClient();
			await client.connect(false);
			await client.call(
				"hello",
				{ protocol: PROTOCOL_VERSION, registration: { role: "cli" } },
				DAEMON_URL_TIMEOUT_MS,
			);
		}
		const { app } = await client.call<{ app?: AppStatus }>(
			"status",
			{},
			DAEMON_URL_TIMEOUT_MS,
		);
		return app?.state === "serving" ? app.url : null;
	} catch {
		return null;
	} finally {
		if (owned) client?.close();
	}
}
