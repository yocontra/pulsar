import { existsSync, readFileSync } from "node:fs";
import { homedir, userInfo } from "node:os";
import { dirname, isAbsolute, join } from "node:path";
import {
	type Checks as CheckList,
	Checks,
	checkLine,
	type DoctorJson,
} from "../diagnostics/checks.ts";
import {
	type ClientErrorSummary,
	clientErrorNote,
} from "../diagnostics/client-errors.ts";
import { exec } from "../exec.ts";
import { ACP_PROVIDERS } from "../harnesses/acp-catalog.ts";
import { CLIENTS } from "../harnesses/index.ts";
import { envPort } from "../http/config.ts";
import type { DiagFacts, DiagHarness } from "../http/wire.ts";
import type { LagStats } from "../service/jobs.ts";
import type { PoolMachine } from "../service/pool.ts";
import type { AppStatus } from "../types.ts";
import { newer } from "../util.ts";
import { VERSION } from "../version.ts";
import { getPath, readJsonc, which } from "./files.ts";
import { loadJsonc } from "./jsonc.ts";
import { appWaitingLine, type MeshFacts } from "./mesh-doctor.ts";
import { APPROVAL_HOOKS, withDaemonClient } from "./shared.ts";

interface Status {
	version: string;
	protocol: number;
	pid: number;
	agents: number;
	/** Absent on older daemons. */
	eventLoop?: LagStats;
	/** Claude sessions on a hook without `--timeout`; absent on older daemons. */
	oldHookSessions?: { name: string; pid: number | null }[];
	/** Run by launchd/systemd; absent on older daemons. */
	service?: boolean;
	/** Whether it serves the app; absent on older daemons. */
	app?: AppStatus;
	/** App load errors devices reported lately; absent on older daemons. */
	clientErrors?: ClientErrorSummary;
}

async function latestVersion(): Promise<string | null> {
	try {
		const res = await fetch("https://registry.npmjs.org/pulsar/latest", {
			signal: AbortSignal.timeout(3000),
		});
		if (!res.ok) return null;
		return ((await res.json()) as { version?: string }).version ?? null;
	} catch {
		return null;
	}
}

/** Daemon's PATH vs login shell's PATH (`json` runs under the service). */
export function commandPath(
	json: boolean,
	shellPath: string | null,
	envPath = process.env.PATH ?? "",
): string | null {
	return json ? shellPath : envPath;
}

/** Detected harnesses (`partial` when login shell PATH couldn't be read). */
export function detectHarnesses<C extends { detect(path?: string): boolean }>(
	clients: readonly C[],
	json: boolean,
	shellPath: string | null,
): { detected: C[]; partial: boolean } {
	return {
		detected: clients.filter((c) =>
			c.detect(json ? (shellPath ?? undefined) : undefined),
		),
		partial: json && shellPath === null,
	};
}

/** A harness's `--version`: its first version number, else its first line. */
export function parseVersion(out: string): string | null {
	const m = out.match(/\d+\.\d+(?:\.\d+)?(?:[-+][\w.]+)?/);
	return m ? m[0] : out.split("\n")[0]?.trim().slice(0, 60) || null;
}

/** `PULSAR_BIN:<command>:<path>` and `PULSAR_PATH:<PATH>` lines from a shell's output. */
export function parseBinLines(stdout: string): {
	bins: Map<string, string>;
	path: string | null;
} {
	const bins = new Map<string, string>();
	for (const m of stdout.matchAll(/PULSAR_BIN:([a-z][a-z0-9-]*):(\/[^\r\n]*)/g))
		bins.set(m[1]!, m[2]!.trim());
	const path = stdout.match(/PULSAR_PATH:(\/[^\r\n]*)/)?.[1]?.trim();
	return { bins, path: path || null };
}

/**
 * Where a login shell finds each command: the operator's PATH, which the
 * daemon's service PATH is not. Null when the shell fails.
 */
async function loginShellPaths(
	bins: string[],
): Promise<ReturnType<typeof parseBinLines> | null> {
	let shell: string | undefined;
	try {
		shell = userInfo().shell ?? undefined;
	} catch {}
	shell ||= process.env.SHELL;
	if (!shell || !isAbsolute(shell)) shell = "/bin/sh";
	// Fixed command names only (driver ids), never input.
	const script = `for c in ${bins.join(" ")}; do p=$(command -v "$c" 2>/dev/null) && printf '\\nPULSAR_BIN:%s:%s\\n' "$c" "$p"; done; printf '\\nPULSAR_PATH:%s\\n' "$PATH"; exit 0`;
	const r = await exec(shell, ["-lic", script], {
		timeoutMs: 15_000,
		cwd: homedir(),
	});
	return r.ok && !r.timedOut ? parseBinLines(r.stdout) : null;
}

async function harnessVersion(
	path: string | null,
	shellPath: string | null,
): Promise<string | null> {
	if (!path) return null;
	// With the login shell's PATH: a wrapper script may need its tools.
	const r = await exec(path, ["--version"], {
		timeoutMs: 4000,
		...(shellPath ? { env: { ...process.env, PATH: shellPath } } : {}),
	});
	return r.ok ? parseVersion(r.stdout || r.stderr || "") : null;
}

function missingHookBins(commands: string[]): string[] {
	const out = new Set<string>();
	for (const cmd of commands) {
		const parts =
			cmd.replace(/^exec\s+/, "").match(/'(?:\\'|[^'])*'|\S+/g) ?? [];
		for (const p of parts.slice(0, 2)) {
			const bin = p.replace(/^'|'$/g, "").replaceAll("'\\''", "'");
			if (bin.startsWith("/") && !existsSync(bin)) out.add(bin);
		}
	}
	return [...out];
}

/** Checks daemon and harness integrations; with `json`, writes `DoctorJson` and skips npm. */
export async function runDoctor(
	opts: {
		quiet?: boolean;
		meshOnly?: boolean;
		json?: boolean;
		problemsOnly?: boolean;
	} = {},
): Promise<number> {
	await loadJsonc();
	let shown = "daemon";
	let printed = 0;
	const checks = new Checks(
		opts.json
			? undefined
			: (c) => {
					if (opts.problemsOnly && c.level !== "bad") return;
					if (opts.problemsOnly && !printed++) console.log("");
					if (
						c.group === "mesh" &&
						c.level !== "note" &&
						shown !== "mesh" &&
						!opts.meshOnly &&
						!opts.problemsOnly
					)
						console.log("agent mesh");
					shown = c.group;
					console.log(`  ${checkLine(c)}`);
				},
	);
	const facts = await doctorChecks(checks, opts);
	if (opts.json)
		console.log(
			JSON.stringify({
				version: VERSION,
				checks: checks.list,
				facts,
			} satisfies DoctorJson),
		);
	return checks.problems ? 1 : 0;
}

/** The one list of doctor checks (the CLI and the app both show it). */
async function doctorChecks(
	checks: CheckList,
	opts: { quiet?: boolean; meshOnly?: boolean; json?: boolean },
): Promise<DiagFacts> {
	const { ok, bad, note } = checks;
	const facts: DiagFacts = { tailscale: null, certDays: null, harnesses: [] };
	const mesh = async () => {
		checks.group = "mesh";
		const m = await runMeshChecks(checks);
		if (m) {
			facts.tailscale = m.tailscale;
			facts.certDays = m.certDays;
		}
	};
	if (opts.meshOnly) {
		// Read-only: no daemon is started.
		await mesh();
		return facts;
	}
	checks.group = "daemon";
	let oldHooks: Status["oldHookSessions"] = [];
	try {
		await withDaemonClient(async (client) => {
			const s = await client.call<Status>("status");
			oldHooks = s.oldHookSessions ?? [];
			const mode =
				s.service === undefined
					? ""
					: s.service
						? ", background service"
						: ", on demand";
			// A healthy event loop is part of the daemon line; a stalling one gets its own.
			const loop =
				s.eventLoop && !s.eventLoop.lastStall
					? `, event loop p99 ${s.eventLoop.p99} ms`
					: "";
			ok(
				`daemon ${s.version} running (pid ${s.pid}${mode}), ${s.agents} live agent${s.agents === 1 ? "" : "s"}${loop}`,
			);
			const waiting = s.app ? appWaitingLine(s.app) : null;
			if (waiting)
				bad(
					`app: ${waiting}`,
					s.app?.state === "retrying" && s.app.tailscale
						? "check `tailscale status`; the app comes up on the next try once Tailscale is up"
						: undefined,
				);
			const lag = s.eventLoop;
			if (lag) {
				const line = `event loop: p99 ${lag.p99} ms, max ${lag.max} ms`;
				if (lag.lastStall) {
					const c = lag.causes;
					const causes = c
						? ` (${c.busy} JS, ${c.gc} GC, ${c.starved} starved of CPU)`
						: "";
					const top = lag.lastStall.cause?.top.length
						? `; top: ${lag.lastStall.cause.top.join(", ")}`
						: "";
					note(
						`${line}; ${lag.stalls} stall(s) over 200 ms${causes}, last ${lag.lastStall.ms} ms at ${lag.lastStall.at} (running: ${lag.lastStall.culprit}${top})`,
					);
				}
				if (lag.gc?.long)
					note(
						`garbage collection: ${lag.gc.long} pause(s) of 50 ms or more, longest ${lag.gc.maxMs} ms`,
					);
			}
			const loadErrors = clientErrorNote(s.clientErrors);
			if (loadErrors) note(loadErrors.text, loadErrors.fix);
			if (s.version !== VERSION)
				note(
					`daemon runs ${s.version}; it switches to ${VERSION} after \`pulsar stop\``,
				);
		}, true);
	} catch (e) {
		bad(`daemon: ${(e as Error).message}`);
	}

	checks.group = "harnesses";
	// For the app (the CLI never asked): the PATH the operator's commands
	// run with (the service's own PATH is not it), and harness versions.
	const paths = opts.json
		? await loginShellPaths([
				...new Set([
					...CLIENTS.map((c) => c.bin),
					...ACP_PROVIDERS.map((p) => p.binary),
				]),
			])
		: null;
	const { detected, partial } = detectHarnesses(
		CLIENTS,
		opts.json === true,
		paths?.path ?? null,
	);
	if (partial)
		note(
			"harnesses: only those found without your login shell are listed (its PATH couldn't be read)",
		);
	const found: Promise<DiagHarness>[] = [];
	const versions = new Map<string, Promise<string | null>>();
	function versionOf(bin: string | null) {
		if (!bin) return Promise.resolve(null);
		const cached = versions.get(bin);
		if (cached) return cached;
		const result = harnessVersion(bin, paths?.path ?? null);
		versions.set(bin, result);
		return result;
	}
	const configuredLabels: string[] = [];
	for (const c of detected) {
		const configured = c.configured();
		if (configured) configuredLabels.push(c.label);
		else
			note(
				`${c.label}: found, not configured`,
				`run \`pulsar setup --client ${c.id}\``,
			);
		found.push(
			versionOf(
				paths?.bins.get(c.bin) ?? which(c.bin, paths?.path ?? undefined),
			).then((version) => ({
				id: c.id,
				label: c.label,
				version,
				configured,
			})),
		);
	}
	// One line for every configured agent, not one each.
	if (configuredLabels.length)
		ok(`agents configured: ${configuredLabels.join(", ")}`);
	const acpChecks = await Promise.all(
		ACP_PROVIDERS.map(async (provider) => {
			const bin =
				paths?.bins.get(provider.binary) ??
				which(provider.binary, paths?.path ?? undefined);
			if (!bin) return null;
			return { provider, bin, version: await versionOf(bin) };
		}),
	);
	const acp = acpChecks.filter((item) => item !== null);
	if (acp.length)
		ok(
			`ACP: ${acp.map(({ provider, version }) => `${provider.id}${version ? ` ${version}` : ""}`).join(", ")} (start with \`pulsar acp <name>\`)`,
		);
	facts.harnesses = await Promise.all(found);
	// The `/` menu's built-in commands are a static list per CLI version.
	const { builtinsFor } = await import("../harnesses/builtins.ts");
	for (const h of facts.harnesses) {
		const list = builtinsFor(h.id, h.version);
		if (list?.stale)
			note(
				`${h.label} ${h.version}: built-in commands were checked against ${list.listVersion} and may differ`,
				"update pulsar",
			);
	}

	if (CLIENTS.some((c) => c.id === "opencode" && c.detect())) {
		// The daemon runs `opencode api`; its PATH may find an old OpenCode first.
		const { staleOpencodeOnPath, OPENCODE_HOME_BIN } = await import(
			"../harnesses/opencode-api.ts"
		);
		const { serviceVariables } = await import("./service.ts");
		const daemonPath = serviceVariables(process.env, process.execPath).PATH;
		const stale = await staleOpencodeOnPath(daemonPath ?? "");
		if (stale)
			note(
				`OpenCode: the daemon's PATH finds ${stale.path} (${stale.version}), too old for \`opencode api\`; Pulsar uses ${OPENCODE_HOME_BIN()} instead`,
				"update or remove the old one",
			);
	}

	if (detected.some((c) => c.id === "antigravity")) {
		const {
			ANTIGRAVITY_HOOK_EVENTS,
			ANTIGRAVITY_HOOK_GROUP,
			ANTIGRAVITY_HOOK_MARKER,
			antigravityHookPath,
		} = await import("../harnesses/antigravity-hook-config.ts");
		const { ANTIGRAVITY_ALLOW_RULES, antigravitySettingsPath } = await import(
			"./antigravity.ts"
		);
		const hookFile = antigravityHookPath();
		const hooksGroup = getPath(readJsonc(hookFile), [ANTIGRAVITY_HOOK_GROUP]);
		const commands: string[] = [];
		const findAgCmd = (rows: unknown): string | null => {
			if (!Array.isArray(rows)) return null;
			for (const row of rows) {
				const cmd = getPath(row, ["command"]);
				if (
					typeof cmd === "string" &&
					cmd.trimEnd().endsWith(ANTIGRAVITY_HOOK_MARKER)
				)
					return cmd;
			}
			return null;
		};
		const missingEvents: string[] = [];
		for (const event of [
			...ANTIGRAVITY_HOOK_EVENTS,
			"PostInvocation",
			"Stop",
		]) {
			const cmd = findAgCmd(getPath(hooksGroup, [event]));
			if (cmd) commands.push(cmd);
			else missingEvents.push(event);
		}
		const preTools = getPath(hooksGroup, ["PreToolUse"]);
		const preToolCmd = Array.isArray(preTools)
			? (preTools.map((g) => findAgCmd(getPath(g, ["hooks"]))).find(Boolean) ??
				null)
			: null;
		if (preToolCmd) commands.push(preToolCmd);
		else missingEvents.push("PreToolUse");
		const missingBins = missingHookBins(commands);
		if (missingBins.length)
			bad(
				`Google Antigravity hooks: configured binary missing (${missingBins.join(", ")})`,
				"re-run `pulsar setup --client antigravity`",
			);
		else if (missingEvents.length)
			note(
				`Google Antigravity hooks: missing ${missingEvents.join(", ")} in ~/.gemini/config/hooks.json`,
				"run `pulsar setup --client antigravity`",
			);

		const allowList = getPath(readJsonc(antigravitySettingsPath()), [
			"permissions",
			"allow",
		]);
		const allowed = new Set(
			Array.isArray(allowList)
				? allowList.filter((item): item is string => typeof item === "string")
				: [],
		);
		const missingAllow = ANTIGRAVITY_ALLOW_RULES.filter((r) => !allowed.has(r));
		if (missingAllow.length)
			note(
				`Google Antigravity: Pulsar MCP tools or wake registration are not auto-allowed in settings.json (${missingAllow.join(", ")})`,
				"run `pulsar setup --client antigravity`",
			);

		const wakeRulePath = join(dirname(hookFile), "rules", "pulsar-wake.md");
		let ruleOk = false;
		try {
			ruleOk = readFileSync(wakeRulePath, "utf8").includes("pulsar wake");
		} catch {}
		if (!ruleOk)
			note(
				"Google Antigravity: wake rule ~/.gemini/config/rules/pulsar-wake.md is missing or outdated",
				"run `pulsar setup --client antigravity`",
			);
	}

	checks.group = "daemon";
	const { shimStatus } = await import("./shim.ts");
	const operatorPath = commandPath(opts.json === true, paths?.path ?? null);
	if (operatorPath === null)
		note(
			"`pulsar` command: not checked (your login shell's PATH couldn't be read)",
		);
	else {
		const shim = shimStatus(homedir(), operatorPath);
		(shim.ok ? ok : bad)(shim.message);
	}

	checks.group = "approvals";
	const { meshIsOn, readSettings, remoteConfig, tailnetUrl, tlsSetting } =
		await import("../http/config.ts");
	const { localPasskeyCount, NO_LOCAL_PASSKEY } = await import(
		"./passkey-hint.ts"
	);
	const remote = remoteConfig();

	for (const spec of APPROVAL_HOOKS) {
		const ops = await spec.load();
		const hook = ops.installed();
		if (!hook) {
			if (CLIENTS.some((c) => c.id === spec.client && c.detect()) && meshIsOn())
				note(
					`${spec.label} approvals: off`,
					"run `pulsar mesh on` to answer permission prompts from the app",
				);
			continue;
		}
		const missing = missingHookBins([hook]);
		if (missing.length) {
			bad(
				`${spec.label} approvals: the hook runs ${missing.join(", ")}, which is missing`,
				`re-run \`${spec.rerunCmd}\``,
			);
			continue;
		}
		if (remote.mode === "off")
			note(
				`${spec.label} approvals: hook installed, but the agent mesh is off, so prompts stay in the terminal`,
				"run `pulsar mesh on`",
			);
		else if ((await localPasskeyCount()) === 0)
			note(`${spec.label} approvals: ${NO_LOCAL_PASSKEY}`);
		else ok(`${spec.label} approvals: permission prompts relay to the app`);
		const timeout = ops.installedTimeout();
		if (timeout !== null && timeout < ops.expectedTimeoutS)
			note(
				`${spec.label} approvals: the hook times out after ${timeout} s, then ${spec.fallbackLabel}`,
				`re-run \`${spec.rerunCmd}\` (${ops.expectedTimeoutS} s)`,
			);
		if (spec.client === "claude") {
			if (
				(timeout === null || timeout >= ops.expectedTimeoutS) &&
				!hook.includes("--timeout")
			)
				note(
					"Claude Code approvals: the hook passes no timeout, so the app has 9 minutes to answer",
					"re-run `pulsar setup` to give it a day",
				);
			if (oldHooks.length)
				note(
					`Claude Code approvals: ${oldHooks.length} running session(s) started before the hook passed its timeout (${oldHooks
						.map((o) => (o.pid ? `${o.name}, pid ${o.pid}` : o.name))
						.join("; ")}); the app has 9 minutes to answer their prompts`,
					"restart these sessions to give the app a day to answer",
				);
		}
	}

	checks.group = "remote access";
	if (remote.mode === "tailscale") {
		const { BRING_CERT_HINT, ENABLE_HTTPS_HINT, runTailscale, tailscaleSelf } =
			await import("../http/identity.ts");
		const self = await tailscaleSelf();
		// The operator's own certificate replaces `tailscale cert` (the mesh checks inspect it).
		const ownCert = tlsSetting(readSettings()) !== null;
		// The mesh checks below report the reason when the local CLI cannot read status.
		if (!self)
			note("remote access: could not verify this device’s Tailscale identity");
		else if (!self.ownerLogin)
			bad("remote access: this node has no Tailscale user (a tagged node)");
		else if (!ownCert && !self.certDomains.includes(self.dnsName)) {
			const { readControlPlane } = await import("../http/control.ts");
			const { magicDnsSuffix } = await import("../federation/tailnet.ts");
			const control = await readControlPlane(
				runTailscale,
				magicDnsSuffix(self.dnsName),
			);
			bad(
				`remote access: ${control.kind === "custom" ? BRING_CERT_HINT : ENABLE_HTTPS_HINT}`,
			);
		} else
			ok(
				`remote access: ${tailnetUrl(self.dnsName, remote.port)} for ${self.ownerLogin}`,
			);
	} else if (remote.mode === "dev")
		note(
			`remote access: dev mode for ${remote.login} on http://127.0.0.1:${remote.port}/`,
		);
	if (remote.mode !== "off") await mesh();
	else if (!opts.quiet) {
		// Setup (quiet) prints its own line about the mesh at the end.
		const { MESH_OFF_HINT } = await import("./mesh-cli.ts");
		checks.group = "mesh";
		note(MESH_OFF_HINT);
	}

	checks.group = "daemon";
	if (!existsSync(process.execPath))
		bad(`node binary ${process.execPath} is missing`, "re-run `pulsar setup`");

	// The daemon's report asks npm for nothing (the app compares the pool's versions).
	if (!opts.quiet && !opts.json) {
		const latest = await latestVersion();
		if (latest && newer(latest, VERSION))
			note(`Pulsar ${latest} is available`, "run `npx pulsar@latest setup`");
	}
	return facts;
}

async function queryDaemonStatus<T>(
	pick: (s: { pool?: PoolMachine[]; app?: AppStatus }) => T | undefined,
): Promise<T | null> {
	try {
		return await withDaemonClient(
			async (client) =>
				pick(
					await client.call<{ pool?: PoolMachine[]; app?: AppStatus }>(
						"status",
						{},
					),
				) ?? null,
		);
	} catch {
		return null;
	}
}

async function runMeshChecks(checks: CheckList): Promise<MeshFacts | null> {
	const { ok, bad, note } = checks;
	const { readSettings, remoteConfig, tlsSetting } = await import(
		"../http/config.ts"
	);
	const settings = readSettings();
	const { runTailscale } = await import("../http/identity.ts");
	const { meshChecks } = await import("./mesh-doctor.ts");
	const { runCommand, serviceEnv } = await import("./service.ts");
	const remote = remoteConfig();
	if (remote.mode === "dev") {
		note(
			`remote access: dev mode for ${remote.login} on http://127.0.0.1:${remote.port}/`,
		);
		return null;
	}
	return await meshChecks(
		{
			tailscale: runTailscale,
			run: runCommand,
			fetch,
			service: serviceEnv(),
			remoteOn: remote.mode === "tailscale",
			port: envPort(),
			tls: tlsSetting(settings),
			...(settings.rpId ? { rpId: settings.rpId } : {}),
			allowed: (await import("../federation/config.ts")).readPoolConfig().allow,
			// The daemon's own view of each peer's link (its federation).
			pool: () => queryDaemonStatus((s) => s.pool),
			app: () => queryDaemonStatus((s) => s.app),
		},
		{ ok, bad, note },
	);
}
