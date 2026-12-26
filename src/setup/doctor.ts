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
import { ACP_PROVIDERS } from "../harness-catalog/acp-catalog.ts";
import { CLIENTS } from "../harnesses/index.ts";
import type { DiagFacts, DiagHarness } from "../http/wire.ts";
import { envPort } from "../net/config.ts";
import type { LagStats } from "../service/jobs.ts";
import type { PoolMachine } from "../service/pool.ts";
import { getPath, readJsonc, which } from "../setup-kit/files.ts";
import { style } from "../style.ts";
import type { AppStatus } from "../types.ts";
import { VERSION } from "../version.ts";
import { newer } from "../version-skew.ts";
import { loadJsonc } from "./jsonc.ts";
import { appWaitingLine, type MeshFacts } from "./mesh-doctor.ts";
import { APPROVAL_HOOKS, withDaemonClient } from "./shared.ts";

interface Status {
	version: string;
	protocol: number;
	pid: number;
	agents: number;
	eventLoop?: LagStats;
	oldHookSessions?: { name: string; pid: number | null }[];
	service?: boolean;
	app?: AppStatus;
	clientErrors?: ClientErrorSummary;
}

async function latestVersion(): Promise<string | null> {
	try {
		const res = await fetch("https://registry.npmjs.org/pulsar/latest", {
			signal: AbortSignal.timeout(3000),
		});
		return res.ok
			? (((await res.json()) as { version?: string }).version ?? null)
			: null;
	} catch {
		return null;
	}
}

export const commandPath = (
	json: boolean,
	shellPath: string | null,
	envPath = process.env.PATH ?? "",
): string | null => (json ? shellPath : envPath);

export const detectHarnesses = <C extends { detect(path?: string): boolean }>(
	clients: readonly C[],
	json: boolean,
	shellPath: string | null,
) => ({
	detected: clients.filter((c) =>
		c.detect(json ? (shellPath ?? undefined) : undefined),
	),
	partial: json && shellPath === null,
});

export function parseVersion(out: string): string | null {
	return (
		out.match(/\d+\.\d+(?:\.\d+)?(?:[-+][\w.]+)?/)?.[0] ??
		(out.split("\n")[0]?.trim().slice(0, 60) || null)
	);
}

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

async function loginShellPaths(
	bins: string[],
): Promise<ReturnType<typeof parseBinLines> | null> {
	let shell: string | undefined;
	try {
		shell = userInfo().shell ?? undefined;
	} catch {}
	shell ||= process.env.SHELL;
	if (!shell || !isAbsolute(shell)) shell = "/bin/sh";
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

const pad2 = (n: number) => String(n).padStart(2, "0");

/** A time in the local time zone: `14:05`, with the date when it is not today. */
export function localTime(at: string | number, now = Date.now()): string {
	const d = new Date(at);
	if (Number.isNaN(d.getTime())) return String(at);
	const time = `${pad2(d.getHours())}:${pad2(d.getMinutes())}`;
	return d.toDateString() === new Date(now).toDateString()
		? time
		: `${d.getFullYear()}-${pad2(d.getMonth() + 1)}-${pad2(d.getDate())} ${time}`;
}

/**
 * The event-loop note. `short` is the default terminal text, `full` is the
 * `-v` text and `json` keeps the ISO time for programs.
 */
export function eventLoopNote(
	lag: LagStats,
	detail: "short" | "full" | "json",
	now = Date.now(),
): string | null {
	const last = lag.lastStall;
	if (!last) return null;
	const at = detail === "json" ? last.at : localTime(last.at, now);
	if (detail === "short")
		return `event loop: ${lag.stalls} stall(s) over 200 ms, longest ${lag.max} ms, last ${last.ms} ms at ${at} (-v shows the detail)`;
	const c = lag.causes;
	const causes = c
		? ` (${c.busy} JS, ${c.gc} GC, ${c.starved} starved of CPU)`
		: "";
	const top = last.cause?.top.length
		? `; top: ${last.cause.top.join(", ")}`
		: "";
	return `event loop: p99 ${lag.p99} ms, max ${lag.max} ms; ${lag.stalls} stall(s) over 200 ms${causes}, last ${last.ms} ms at ${at} (running: ${last.culprit}${top})`;
}

/** One note for every harness that is newer than its list of built-in commands. */
export function builtinsNote(
	stale: readonly { label: string; version: string | null }[],
): string | null {
	if (!stale.length) return null;
	const names = stale.map(
		(h) => `${h.label}${h.version ? ` ${h.version}` : ""}`,
	);
	return `built-in commands can differ in newer harness versions: ${names.join(", ")}`;
}

export function doctorSummary(
	checks: readonly { level: "ok" | "note" | "bad" }[],
): string {
	const count = (level: string) =>
		checks.filter((c) => c.level === level).length;
	const bad = count("bad");
	const notes = count("note");
	return `${count("ok")} passed, ${notes} note${notes === 1 ? "" : "s"}, ${bad} problem${bad === 1 ? "" : "s"}`;
}

export async function runDoctor(
	opts: {
		quiet?: boolean;
		meshOnly?: boolean;
		json?: boolean;
		problemsOnly?: boolean;
		verbose?: boolean;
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
	else if (!opts.problemsOnly && !opts.quiet) {
		const line = doctorSummary(checks.list);
		console.log(
			`\n${checks.problems ? `${style.sym.err} ${style.err(line)}` : `${style.sym.ok} ${line}`}`,
		);
	}
	return checks.problems ? 1 : 0;
}

async function doctorChecks(
	checks: CheckList,
	opts: {
		quiet?: boolean;
		meshOnly?: boolean;
		json?: boolean;
		verbose?: boolean;
	},
): Promise<DiagFacts> {
	const { ok, bad, note } = checks;
	const facts: DiagFacts = { tailscale: null, certDays: null, harnesses: [] };
	const mesh = async () => {
		checks.group = "mesh";
		const m = await runMeshChecks(checks);
		if (!m) return;
		facts.tailscale = m.tailscale;
		facts.certDays = m.certDays;
	};
	if (opts.meshOnly) {
		await mesh();
		return facts;
	}
	checks.group = "daemon";
	const desktop = await import("../desktop/desktop.ts");
	if (await desktop.configured()) {
		const state = await desktop.desktopState();
		if (state.canOpen) ok(`Desktop: ${state.message}`);
		else note(state.message, "pulsar setup --desktop");
	}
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
			const stalls =
				lag &&
				eventLoopNote(
					lag,
					opts.json ? "json" : opts.verbose ? "full" : "short",
				);
			if (stalls) note(stalls);
			if (lag?.gc?.long)
				note(
					`garbage collection: ${lag.gc.long} pause(s) of 50 ms or more, longest ${lag.gc.maxMs} ms`,
				);
			const loadErrors = clientErrorNote(s.clientErrors);
			if (loadErrors) note(loadErrors.text, loadErrors.fix);
			if (s.version !== VERSION)
				note(
					`daemon runs ${s.version}; it switches to ${VERSION} after \`pulsar stop\``,
				);
		}, true);
	} catch (e) {
		bad(
			`The daemon did not answer the status request: ${(e as Error).message}`,
		);
	}

	checks.group = "harnesses";
	const paths = opts.json
		? await loginShellPaths([
				...new Set([
					...CLIENTS.map((c) => c.bin),
					...ACP_PROVIDERS.map((p) => p.binary),
				]),
			])
		: null;
	const pathEnv = paths?.path ?? null;
	const findBin = (b: string) =>
		paths?.bins.get(b) ?? which(b, pathEnv ?? undefined);
	const { detected, partial } = detectHarnesses(
		CLIENTS,
		opts.json === true,
		pathEnv,
	);
	if (partial)
		note(
			"harnesses: only those found without your login shell are listed (its PATH couldn't be read)",
		);
	const versions = new Map<string, Promise<string | null>>();
	const versionOf = (bin: string | null) => {
		if (!bin) return Promise.resolve(null);
		let v = versions.get(bin);
		if (!v) {
			v = harnessVersion(bin, pathEnv);
			versions.set(bin, v);
		}
		return v;
	};
	const found = detected.map(async (c): Promise<DiagHarness> => {
		if (c.id === "kiro") {
			const login = await exec("kiro-cli", ["whoami"], { timeoutMs: 5000 });
			if (!login.ok || /not logged in/i.test(login.stdout + login.stderr))
				note("Kiro CLI needs authentication", "Run kiro-cli login");
		}
		const configured = c.configured();
		if (!configured)
			note(
				`${c.label}: found, not configured`,
				`run \`pulsar setup --client ${c.id}\``,
			);
		return {
			id: c.id,
			label: c.label,
			version: await versionOf(findBin(c.bin)),
			configured,
		};
	});
	const acpFound = Promise.all(
		ACP_PROVIDERS.map(async (provider) => {
			const bin = findBin(provider.binary);
			return bin ? { provider, version: await versionOf(bin) } : null;
		}),
	);
	facts.harnesses = await Promise.all(found);
	const configuredLabels = facts.harnesses
		.filter((h) => h.configured)
		.map((h) => h.label);
	if (configuredLabels.length)
		ok(`agents configured: ${configuredLabels.join(", ")}`);
	const acp = (await acpFound).filter((item) => item !== null);
	if (acp.length)
		ok(
			`ACP: ${acp.map(({ provider, version }) => `${provider.id}${version ? ` ${version}` : ""}`).join(", ")} (start with \`pulsar acp <name>\`)`,
		);
	const { builtinsFor } = await import("../harnesses/builtins.ts");
	const staleBuiltins = builtinsNote(
		facts.harnesses.filter((h) => builtinsFor(h.id, h.version)?.stale),
	);
	if (staleBuiltins) note(staleBuiltins);

	if (CLIENTS.some((c) => c.id === "opencode" && c.detect())) {
		const { staleOpencodeOnPath, OPENCODE_HOME_BIN } = await import(
			"../harnesses/opencode-api.ts"
		);
		const { serviceVariables } = await import("./service.ts");
		const stale = await staleOpencodeOnPath(
			serviceVariables(process.env, process.execPath).PATH ?? "",
		);
		if (stale)
			note(
				`OpenCode: the daemon's PATH finds ${stale.path} (${stale.version}), too old for \`opencode api\`; Pulsar uses ${OPENCODE_HOME_BIN()} instead`,
				"update or remove the old one",
			);
	}

	if (detected.some((c) => c.id === "claude")) {
		const { configDir } = await import("../harnesses/claude-ident.ts");
		if (
			getPath(readJsonc(join(configDir(), "settings.json")), ["statusLine"]) ===
			undefined
		)
			note(
				"Claude Code: statusLine not configured; subscription limits won't appear on Usage",
				"run `pulsar setup --claude-limits` (or `pulsar setup --client claude`)",
			);
	}

	if (detected.some((c) => c.id === "antigravity")) {
		const {
			ANTIGRAVITY_HOOK_EVENTS,
			ANTIGRAVITY_HOOK_GROUP,
			ANTIGRAVITY_HOOK_MARKER,
			antigravityHookPath,
		} = await import("../harnesses/antigravity-hook-config.ts");
		const {
			ANTIGRAVITY_ALLOW_RULES,
			antigravitySettingsPath,
			installedAntigravityApprovalHook,
		} = await import("../harnesses/antigravity-setup.ts");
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
		for (const ev of [...ANTIGRAVITY_HOOK_EVENTS, "PostInvocation", "Stop"]) {
			const cmd = findAgCmd(getPath(hooksGroup, [ev]));
			if (cmd) commands.push(cmd);
			else missingEvents.push(ev);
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
				? allowList.filter((i): i is string => typeof i === "string")
				: [],
		);
		const missingAllow = ANTIGRAVITY_ALLOW_RULES.filter((r) => !allowed.has(r));
		if (missingAllow.length)
			note(
				`Google Antigravity: Pulsar MCP tools or wake registration are not auto-allowed in settings.json (${missingAllow.join(", ")})`,
				"run `pulsar setup --client antigravity`",
			);

		let ruleOk = false;
		try {
			ruleOk = readFileSync(
				join(dirname(hookFile), "rules", "pulsar-wake.md"),
				"utf8",
			).includes("pulsar wake");
		} catch {}
		if (!ruleOk)
			note(
				"Google Antigravity: wake rule ~/.gemini/config/rules/pulsar-wake.md is missing or outdated",
				"run `pulsar setup --client antigravity`",
			);
		if (installedAntigravityApprovalHook(hookFile))
			bad(
				"Google Antigravity: legacy pulsar-approvals PreToolUse hook blocks CLI permission prompts",
				"run `pulsar setup --client antigravity` to remove it",
			);
	}

	checks.group = "daemon";
	const { shimStatus } = await import("../setup-kit/shim.ts");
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
		await import("../net/config.ts");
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
			await import("../net/identity.ts");
		const self = await tailscaleSelf();
		const ownCert = tlsSetting(readSettings()) !== null;
		if (!self)
			note("remote access: could not verify this device’s Tailscale identity");
		else if (!self.ownerLogin)
			bad("remote access: this node has no Tailscale user (a tagged node)");
		else if (!ownCert && !self.certDomains.includes(self.dnsName)) {
			const { readControlPlane } = await import("../net/control.ts");
			const { magicDnsSuffix } = await import("../net/tailnet.ts");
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
	{
		const { readSettings, remoteMcpConfig } = await import("../net/config.ts");
		const mcpCfg = remoteMcpConfig(process.env, readSettings());
		if (mcpCfg.enabled) {
			const { probeRemoteMcpHealth } = await import("../remote-mcp/setup.ts");
			const health = await probeRemoteMcpHealth(mcpCfg);
			if (!health.localOk)
				bad(
					`remote-mcp: not listening on http://127.0.0.1:${mcpCfg.port}/health`,
					"run `pulsar remote-mcp enable`",
				);
			else if (!health.funnel.active && health.tailscale.kind === "running")
				note(
					`remote-mcp: listening locally, but Tailscale Funnel is not routing port ${mcpCfg.port}`,
					"run `pulsar remote-mcp enable`",
				);
			else if (health.publicUrl && health.publicOk === false)
				bad(
					`remote-mcp: public HTTPS check failed at ${health.publicUrl} (${health.publicError ?? "unreachable"})`,
					"run `pulsar remote-mcp enable`",
				);
			else if (health.publicUrl && health.publicOAuthOk === false)
				bad(
					`remote-mcp: OAuth metadata check failed at ${health.publicUrl}`,
					"run `pulsar remote-mcp enable`",
				);
			else
				ok(
					`remote-mcp: ${health.publicUrl ? `${health.publicUrl}/mcp` : `http://127.0.0.1:${mcpCfg.port}/mcp`}`,
				);
		}
	}
	if (remote.mode !== "off") await mesh();
	else if (!opts.quiet) {
		const { MESH_OFF_HINT } = await import("./mesh-cli.ts");
		checks.group = "mesh";
		note(MESH_OFF_HINT);
	}

	checks.group = "daemon";
	if (!existsSync(process.execPath))
		bad(`node binary ${process.execPath} is missing`, "re-run `pulsar setup`");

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
		"../net/config.ts"
	);
	const settings = readSettings();
	const { runTailscale } = await import("../net/identity.ts");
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
			pool: () => queryDaemonStatus((s) => s.pool),
			app: () => queryDaemonStatus((s) => s.app),
		},
		{ ok, bad, note },
	);
}
