import { constants } from "node:fs";
import { access, readFile, stat } from "node:fs/promises";
import { homedir } from "node:os";
import { basename, delimiter, isAbsolute, join } from "node:path";
import { exec, type Lane } from "../exec.ts";
import type { ProcessInfo } from "../processes.ts";
import { StatCache } from "./shared.ts";

const SERVICE_ARGS = /opencode(\S*)? serve\b.*--service/;

function opencodeServiceProcess(
	table: Map<number, ProcessInfo>,
): ProcessInfo | null {
	for (const p of table.values()) if (SERVICE_ARGS.test(p.args)) return p;
	return null;
}

export function opencodeServiceRunning(
	table: Map<number, ProcessInfo>,
): boolean {
	return opencodeServiceProcess(table) !== null;
}

function serviceExe(
	table: Map<number, ProcessInfo>,
	servicePid: number | null,
): string | null {
	const p = servicePid ? table.get(servicePid) : undefined;
	const argv0 = p && SERVICE_ARGS.test(p.args) ? p.args.split(/\s+/)[0]! : "";
	return isAbsolute(argv0) && /^opencode/i.test(basename(argv0)) ? argv0 : null;
}

export const OPENCODE_HOME_BIN = () =>
	join(process.env.HOME || homedir(), ".opencode", "bin", "opencode");

const MIN_MAJOR = 2;

const versions = new StatCache<string | null>(50);

async function opencodeVersion(bin: string): Promise<string | null> {
	const path = isAbsolute(bin) ? bin : await whichAsync(bin);
	const st = path ? await stat(path).catch(() => null) : null;
	if (!path || !st) return null;
	return versions.getOrLoad(path, st, async () => {
		const r = await exec(path, ["--version"], { timeoutMs: 4000 });
		return /(\d+)\.(\d+)\.(\d+)/.exec(r.ok ? r.stdout : "")?.[0] ?? null;
	});
}

function apiCapable(version: string | null): boolean {
	if (!version) return true;
	return Number(version.split(".")[0]) >= MIN_MAJOR;
}

export async function staleOpencodeOnPath(
	pathEnv: string,
): Promise<{ path: string; version: string } | null> {
	const path = await whichAsync("opencode", pathEnv);
	if (!path) return null;
	const version = await opencodeVersion(path);
	return version && !apiCapable(version) ? { path, version } : null;
}

async function whichAsync(
	name: string,
	pathEnv = process.env.PATH ?? "",
): Promise<string | null> {
	for (const dir of pathEnv.split(delimiter)) {
		if (!dir) continue;
		const p = join(dir, name);
		if (
			await access(p, constants.X_OK).then(
				() => true,
				() => false,
			)
		)
			return p;
	}
	return null;
}

export async function opencodeBin(
	table: Map<number, ProcessInfo>,
	servicePid: number | null,
): Promise<string> {
	const own = serviceExe(table, servicePid);
	if (own) return own;
	if (apiCapable(await opencodeVersion("opencode"))) return "opencode";
	const home = OPENCODE_HOME_BIN();
	if (
		await access(home, constants.X_OK).then(
			() => true,
			() => false,
		)
	)
		return home;
	return "opencode";
}

export interface ServiceEndpoint {
	url: string;
	auth: string;
	pid: number | null;
}

async function serviceEndpoint(): Promise<ServiceEndpoint | null> {
	const state =
		process.env.XDG_STATE_HOME || join(homedir(), ".local", "state");
	try {
		const s = JSON.parse(
			await readFile(join(state, "opencode", "service.json"), "utf8"),
		) as { url?: unknown; password?: unknown; pid?: unknown };
		if (
			typeof s.url !== "string" ||
			!/^http:\/\/(127\.0\.0\.1|localhost|\[::1\]):\d+\/?$/.test(s.url)
		)
			return null;
		const auth =
			typeof s.password === "string" && s.password
				? `Basic ${Buffer.from(`opencode:${s.password}`).toString("base64")}`
				: "";
		return {
			url: s.url.replace(/\/$/, ""),
			auth,
			pid: typeof s.pid === "number" ? s.pid : null,
		};
	} catch {
		return null;
	}
}

export type ApiResult =
	| { ok: true; body: unknown }
	| { ok: false; status: number | null; error: string; uncertain?: boolean };

export interface ApiOptions {
	body?: unknown;
	timeoutMs?: number;
	lane?: Lane;
	httpOnly?: boolean;
}

export async function opencodeRequest(
	table: Map<number, ProcessInfo>,
	method: "GET" | "POST" | "DELETE",
	path: string,
	opts: ApiOptions = {},
): Promise<ApiResult> {
	const timeoutMs = opts.timeoutMs ?? 8000;
	const ep = await serviceEndpoint();
	let httpError: ApiResult | null = null;
	if (ep)
		try {
			const r = await fetch(ep.url + path, {
				method,
				headers: {
					...(ep.auth ? { authorization: ep.auth } : {}),
					...(opts.body !== undefined
						? { "content-type": "application/json" }
						: {}),
				},
				...(opts.body !== undefined ? { body: JSON.stringify(opts.body) } : {}),
				signal: AbortSignal.timeout(timeoutMs),
			});
			const text = await r.text();
			if (r.ok) {
				try {
					return { ok: true, body: text ? JSON.parse(text) : null };
				} catch {
					return { ok: true, body: text };
				}
			}
			httpError = {
				ok: false,
				status: r.status,
				error: `${r.status} ${text.slice(0, 300)}`,
				...(method !== "GET" && (r.status === 408 || r.status >= 500)
					? { uncertain: true }
					: {}),
			};
			const retry =
				method === "GET"
					? r.status !== 404
					: r.status === 401 || r.status === 403;
			if (!retry) return httpError;
		} catch (e) {
			const err = e as Error & { code?: string; cause?: { code?: string } };
			if (method !== "GET" && (err.code ?? err.cause?.code) !== "ECONNREFUSED")
				return { ok: false, status: null, error: err.message, uncertain: true };
		}
	if (opts.httpOnly)
		return httpError ?? { ok: false, status: null, error: "no service" };
	const r = await exec(
		await opencodeBin(table, ep?.pid ?? null),
		[
			"api",
			method,
			path,
			...(opts.body !== undefined ? ["-d", JSON.stringify(opts.body)] : []),
		],
		{
			timeoutMs,
			maxBuffer: 32 * 1024 * 1024,
			lane: opts.lane ?? "background",
		},
	);
	if (!r.ok) {
		if (method === "GET" && httpError) return httpError;
		return {
			ok: false,
			status: null,
			error: r.error ?? "failed",
			...(method !== "GET" && (r.timedOut || r.overflow || r.code !== null)
				? { uncertain: true }
				: {}),
		};
	}
	try {
		return { ok: true, body: r.stdout.trim() ? JSON.parse(r.stdout) : null };
	} catch {
		return {
			ok: false,
			status: null,
			error: "not JSON",
			...(method !== "GET" ? { uncertain: true } : {}),
		};
	}
}

export async function opencodeGet<T>(
	table: Map<number, ProcessInfo>,
	path: string,
	opts: Omit<ApiOptions, "body"> = {},
): Promise<T | null> {
	const r = await opencodeRequest(table, "GET", path, opts);
	if (!r.ok) return null;
	const body = r.body as { data?: T } | T | null;
	if (body && typeof body === "object" && "data" in body)
		return (body as { data?: T }).data ?? null;
	return body as T | null;
}
