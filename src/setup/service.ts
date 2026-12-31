import { execFile } from "node:child_process";
import {
	existsSync,
	mkdirSync,
	readFileSync,
	rmSync,
	writeFileSync,
} from "node:fs";
import { access, readFile } from "node:fs/promises";
import { homedir } from "node:os";
import { dirname, join, win32 } from "node:path";
import { daemonRuntimeFlags } from "../lazy.ts";
import { installRoot, stateDir } from "../paths.ts";
import { platformCommandAsync } from "../win-command.ts";
import { firstLine } from "./shared.ts";

export const LAUNCHD_LABEL = "io.github.yocontra.pulsar";
const SYSTEMD_UNIT = "pulsar.service";
export const WINDOWS_TASK = "Pulsar";

export interface CommandResult {
	ok: boolean;
	stdout: string;
	stderr: string;
	missing?: boolean;
}

export type CommandRunner = (
	cmd: string,
	args: string[],
	timeoutMs?: number,
) => Promise<CommandResult>;

export const runCommand: CommandRunner = async (
	cmd,
	args,
	timeoutMs = 10_000,
) => {
	const run = await platformCommandAsync(cmd, args);
	return new Promise((resolve) => {
		try {
			execFile(
				run.cmd,
				run.args,
				{
					timeout: timeoutMs,
					maxBuffer: 8 * 1024 * 1024,
					windowsHide: true,
					...(run.windowsVerbatimArguments && {
						windowsVerbatimArguments: true,
					}),
				},
				(err, stdout, stderr) =>
					resolve({
						ok: !err,
						stdout: String(stdout ?? ""),
						stderr: String(stderr || (err ? err.message : "")),
						missing: (err as NodeJS.ErrnoException | null)?.code === "ENOENT",
					}),
			).on("error", () => {});
		} catch (e) {
			resolve({ ok: false, stdout: "", stderr: (e as Error).message });
		}
	});
};

export type ServiceKind = "launchd" | "systemd" | "schtasks";

export interface ServiceEnv {
	platform: NodeJS.Platform;
	home: string;
	uid: number;
	node: string;
	installDir: string;
	stateDir: string;
	configHome?: string;
	env: Record<string, string>;
	run: CommandRunner;
	wait?: (ms: number) => Promise<void>;
}

/** Open a URL in the default browser; false when the opener fails. */
export async function openUrl(url: string): Promise<boolean> {
	const opener =
		process.platform === "darwin"
			? "open"
			: process.platform === "win32"
				? "explorer"
				: "xdg-open";
	return (await runCommand(opener, [url])).ok;
}

export function serviceEnv(run: CommandRunner = runCommand): ServiceEnv {
	return {
		platform: process.platform,
		home: homedir(),
		uid: process.getuid?.() ?? 0,
		node: process.execPath,
		installDir: join(installRoot(), "current"),
		stateDir: stateDir(),
		...(process.env.XDG_CONFIG_HOME && {
			configHome: process.env.XDG_CONFIG_HOME,
		}),
		env: serviceVariables(process.env, process.execPath),
		run,
	};
}

const KEPT = [
	"PULSAR_HOME",
	"PULSAR_INSTALL_ROOT",
	"PULSAR_HTTP_PORT",
	"NODE_EXTRA_CA_CERTS",
	"XDG_STATE_HOME",
	"XDG_DATA_HOME",
];

export function serviceVariables(
	env: NodeJS.ProcessEnv,
	node: string,
	platform: NodeJS.Platform = process.platform,
): Record<string, string> {
	let pathVal: string;
	if (platform === "win32") {
		const pathKey = Object.keys(env).find((k) => k.toUpperCase() === "PATH");
		const ts = win32.join(env.ProgramFiles ?? "C:\\Program Files", "Tailscale");
		pathVal = [
			...new Set(
				[
					win32.dirname(node),
					ts,
					...(pathKey ? (env[pathKey] ?? "").split(";") : []),
				].filter(Boolean),
			),
		].join(";");
	} else {
		pathVal = [
			...new Set([
				dirname(node),
				"/opt/homebrew/bin",
				"/usr/local/bin",
				"/Applications/Tailscale.app/Contents/MacOS",
				"/usr/bin",
				"/bin",
				"/usr/sbin",
				"/sbin",
			]),
		].join(":");
	}
	const out: Record<string, string> = { PATH: pathVal };
	for (const key of KEPT) if (env[key]) out[key] = env[key]!;
	return out;
}

const PLATFORM_KIND: Partial<Record<NodeJS.Platform, ServiceKind>> = {
	darwin: "launchd",
	linux: "systemd",
	win32: "schtasks",
};

const serviceFile = (env: ServiceEnv, kind: ServiceKind) =>
	kind === "schtasks"
		? win32.join(env.stateDir, "service.vbs")
		: kind === "launchd"
			? join(env.home, "Library", "LaunchAgents", `${LAUNCHD_LABEL}.plist`)
			: join(
					env.configHome ?? join(env.home, ".config"),
					"systemd",
					"user",
					SYSTEMD_UNIT,
				);

export const serviceCli = (env: ServiceEnv) =>
	(env.platform === "win32" ? win32.join : join)(
		env.installDir,
		"dist",
		"cli.js",
	);

const serviceArgs = (env: ServiceEnv): string[] => [
	env.node,
	...daemonRuntimeFlags(env.node),
	serviceCli(env),
	"daemon",
	"--service",
];

const xml = (s: string) =>
	s
		.replace(/&/g, "&amp;")
		.replace(/</g, "&lt;")
		.replace(/>/g, "&gt;")
		.replace(/"/g, "&quot;");

// Without ProcessType, launchd runs the daemon at utility priority, so a busy
// machine delays every timer and reply in it.
export function launchdPlist(env: ServiceEnv): string {
	const args = serviceArgs(env)
		.map((a) => `\t\t<string>${xml(a)}</string>`)
		.join("\n");
	const vars = Object.entries(env.env)
		.map(([k, v]) => `\t\t<key>${xml(k)}</key>\n\t\t<string>${xml(v)}</string>`)
		.join("\n");
	const log = xml(join(env.stateDir, "service.log"));
	return `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
	<key>Label</key>
	<string>${LAUNCHD_LABEL}</string>
	<key>ProgramArguments</key>
	<array>
${args}
	</array>
	<key>RunAtLoad</key>
	<true/>
	<key>KeepAlive</key>
	<dict>
		<key>SuccessfulExit</key>
		<false/>
	</dict>
	<key>ThrottleInterval</key>
	<integer>10</integer>
	<key>ProcessType</key>
	<string>Interactive</string>
	<key>StandardOutPath</key>
	<string>${log}</string>
	<key>StandardErrorPath</key>
	<string>${log}</string>
	<key>EnvironmentVariables</key>
	<dict>
${vars}
	</dict>
</dict>
</plist>
`;
}

const sdQuote = (s: string) =>
	`"${s.replace(/\\/g, "\\\\").replace(/"/g, '\\"').replace(/%/g, "%%")}"`;

export function systemdUnit(env: ServiceEnv): string {
	const vars = Object.entries(env.env)
		.map(([k, v]) => `Environment=${sdQuote(`${k}=${v}`)}`)
		.join("\n");
	return `[Unit]
Description=pulsar daemon (agent mesh)
After=network-online.target

[Service]
Type=simple
ExecStart=${serviceArgs(env).map(sdQuote).join(" ")}
Restart=on-failure
RestartSec=10
${vars}

[Install]
WantedBy=default.target
`;
}

const isKind = (k: unknown): k is ServiceKind =>
	k === "launchd" || k === "systemd" || k === "schtasks";

const vbs = (s: string) =>
	s
		.replace(/\0/g, "")
		.split(/\r\n|\r|\n/)
		.map((part) => `"${part.replace(/"/g, '""')}"`)
		.join(" & vbCrLf & ");

export function winQuote(arg: string): string {
	if (arg && !/[\s"]/.test(arg)) return arg;
	return `"${arg.replace(/(\\*)"/g, '$1$1\\"').replace(/(\\+)$/, "$1$1")}"`;
}

const cmdQuote = (arg: string): string => {
	const q = winQuote(arg);
	return /[\s"&|<>()^%!]/.test(arg) && !q.startsWith('"') ? `"${q}"` : q;
};

export function windowsLauncher(env: ServiceEnv): string {
	const rawArgs = serviceArgs(env);
	const log = win32.join(env.stateDir, "service.log");
	if (rawArgs.some((a) => /[\r\n\0]/.test(a)) || /[\r\n\0]/.test(log))
		throw new Error(
			"Windows service launcher arguments cannot contain newlines",
		);
	const cmd = rawArgs.map(cmdQuote).join(" ");
	const vars = Object.entries(env.env)
		.map(([k, v]) => `e(${vbs(k)}) = ${vbs(v)}`)
		.join("\r\n");
	return [
		"' Pulsar background service (written by pulsar setup).",
		`' args: ${JSON.stringify(rawArgs)}`,
		'Set sh = CreateObject("WScript.Shell")',
		'Set e = sh.Environment("Process")',
		vars,
		`code = sh.Run("cmd.exe /d /c " & ${vbs(`"${cmd} >> ${cmdQuote(log)} 2>&1"`)}, 0, True)`,
		"WScript.Quit code",
		"",
	].join("\r\n");
}

// A task without Priority runs below normal, with low I/O priority.
export function taskXml(env: ServiceEnv, launcher: string): string {
	return `<?xml version="1.0" encoding="UTF-16"?>
<Task version="1.2" xmlns="http://schemas.microsoft.com/windows/2004/02/mit/task">
  <RegistrationInfo><Description>Pulsar daemon (agent mesh)</Description></RegistrationInfo>
  <Triggers><LogonTrigger><Enabled>true</Enabled></LogonTrigger></Triggers>
  <Principals><Principal id="Author"><LogonType>InteractiveToken</LogonType><RunLevel>LeastPrivilege</RunLevel></Principal></Principals>
  <Settings>
    <MultipleInstancesPolicy>IgnoreNew</MultipleInstancesPolicy>
    <DisallowStartIfOnBatteries>false</DisallowStartIfOnBatteries>
    <StopIfGoingOnBatteries>false</StopIfGoingOnBatteries>
    <ExecutionTimeLimit>PT0S</ExecutionTimeLimit>
    <Priority>5</Priority>
    <RestartOnFailure><Interval>PT1M</Interval><Count>999</Count></RestartOnFailure>
    <Enabled>true</Enabled>
  </Settings>
  <Actions Context="Author">
    <Exec><Command>wscript.exe</Command><Arguments>//B //Nologo ${xml(winQuote(launcher))}</Arguments><WorkingDirectory>${xml(env.stateDir)}</WorkingDirectory></Exec>
  </Actions>
</Task>
`;
}

const serviceContent = (env: ServiceEnv, kind: ServiceKind) =>
	kind === "launchd"
		? launchdPlist(env)
		: kind === "systemd"
			? systemdUnit(env)
			: windowsLauncher(env);

// Windows Script Host reads a script as ANSI unless it is UTF-16 with a BOM.
const serviceBytes = (env: ServiceEnv, kind: ServiceKind): Buffer =>
	kind === "schtasks"
		? Buffer.from(`\ufeff${serviceContent(env, kind)}`, "utf16le")
		: Buffer.from(serviceContent(env, kind));

const decodeService = (bytes: Buffer): string =>
	bytes[0] === 0xff && bytes[1] === 0xfe
		? bytes.toString("utf16le", 2)
		: bytes.toString("utf8");

interface ServiceRecord {
	kind: ServiceKind;
	file: string;
}

const recordPath = (dir: string) => join(dir, "service.json");
const parseRecord = (raw: string): ServiceRecord | null => {
	try {
		const r = JSON.parse(raw) as ServiceRecord;
		return isKind(r.kind) ? r : null;
	} catch {
		return null;
	}
};

export function readServiceRecord(
	dir: string = stateDir(),
): ServiceRecord | null {
	try {
		return parseRecord(readFileSync(recordPath(dir), "utf8"));
	} catch {
		return null;
	}
}

export const serviceInstalled = (dir: string = stateDir()): boolean =>
	existsSync(recordPath(dir));

export const serviceInstalledAsync = (
	dir: string = stateDir(),
): Promise<boolean> =>
	access(recordPath(dir)).then(
		() => true,
		() => false,
	);

async function readServiceRecordAsync(
	dir: string,
): Promise<ServiceRecord | null> {
	try {
		return parseRecord(await readFile(recordPath(dir), "utf8"));
	} catch {
		return null;
	}
}

let installedNow = false;

export const serviceInstalledThisRun = (): boolean => installedNow;

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
const launchdTarget = (env: ServiceEnv) => `gui/${env.uid}/${LAUNCHD_LABEL}`;

export interface InstallResult {
	kind: ServiceKind;
	file: string;
	change: "installed" | "updated" | "restarted";
}

export async function serviceManagerAvailable(
	env: ServiceEnv,
): Promise<boolean> {
	const kind = PLATFORM_KIND[env.platform] ?? null;
	if (kind === "launchd" || kind === "schtasks") return true;
	return kind === "systemd"
		? (await env.run("systemctl", ["--user", "show-environment"])).ok
		: false;
}

export async function installService(env: ServiceEnv): Promise<InstallResult> {
	const kind = PLATFORM_KIND[env.platform];
	if (!kind)
		throw new Error(`no background service support on ${env.platform}`);
	const file = serviceFile(env, kind);
	const content = serviceBytes(env, kind);
	const existed = existsSync(file);
	const changed = !existed || !readFileSync(file).equals(content);
	if (changed) {
		mkdirSync(dirname(file), { recursive: true });
		writeFileSync(file, content, { mode: 0o644 });
	}
	mkdirSync(env.stateDir, { recursive: true, mode: 0o700 });
	writeFileSync(
		recordPath(env.stateDir),
		`${JSON.stringify({ kind, file } satisfies ServiceRecord, null, "\t")}\n`,
	);
	const change = !existed ? "installed" : changed ? "updated" : "restarted";
	if (kind === "launchd") await loadLaunchd(env, file, changed);
	else if (kind === "schtasks") await loadTask(env, file);
	else await loadSystemd(env);
	installedNow = true;
	return { kind, file, change };
}

async function must(env: ServiceEnv, cmd: string, args: string[]) {
	const r = await env.run(cmd, args);
	if (!r.ok)
		throw new Error(
			`${cmd} ${args.join(" ")} failed: ${firstLine(r.stderr || r.stdout)}`,
		);
}

async function loadLaunchd(env: ServiceEnv, file: string, changed: boolean) {
	const target = launchdTarget(env);
	const loaded = (await env.run("launchctl", ["print", target])).ok;
	if (loaded && !changed) {
		await must(env, "launchctl", ["kickstart", "-k", target]);
		return;
	}
	if (loaded) await env.run("launchctl", ["bootout", target]);
	const wait = env.wait ?? sleep;
	let last: CommandResult | null = null;
	for (let i = 0; i < 10; i++) {
		last = await env.run("launchctl", ["bootstrap", `gui/${env.uid}`, file]);
		if (last.ok) return;
		await wait(500);
	}
	throw new Error(
		`launchctl bootstrap failed: ${firstLine(last?.stderr || last?.stdout || "")}`,
	);
}

async function loadSystemd(env: ServiceEnv) {
	await must(env, "systemctl", ["--user", "daemon-reload"]);
	await must(env, "systemctl", ["--user", "enable", SYSTEMD_UNIT]);
	await must(env, "systemctl", ["--user", "restart", SYSTEMD_UNIT]);
}

async function loadTask(env: ServiceEnv, launcher: string) {
	const file = join(env.stateDir, "service-task.xml");
	writeFileSync(file, `\ufeff${taskXml(env, launcher)}`, "utf16le");
	await must(env, "schtasks", [
		"/Create",
		"/TN",
		WINDOWS_TASK,
		"/XML",
		file,
		"/F",
	]);
	await env.run("schtasks", ["/End", "/TN", WINDOWS_TASK]);
	await stopDaemonHere(env);
	await must(env, "schtasks", ["/Run", "/TN", WINDOWS_TASK]);
}

async function stopDaemonHere(env: ServiceEnv) {
	const { DaemonLock } = await import("../daemon-lock.ts");
	const { socketPathFor } = await import("../paths.ts");
	const pid = await new DaemonLock(socketPathFor(env.stateDir)).holder();
	if (!pid || pid === process.pid) return;
	try {
		process.kill(pid);
	} catch {}
	const wait = env.wait ?? sleep;
	for (let i = 0; i < 20; i++) {
		try {
			process.kill(pid, 0);
		} catch {
			return;
		}
		await wait(250);
	}
}

export async function startService(
	env: ServiceEnv,
): Promise<{ ok: boolean; why: string }> {
	const rec = await readServiceRecordAsync(env.stateDir);
	if (!rec) return { ok: false, why: "no service installed" };
	const [cmd, args]: [string, string[]] =
		rec.kind === "launchd"
			? ["launchctl", ["kickstart", launchdTarget(env)]]
			: rec.kind === "schtasks"
				? ["schtasks", ["/Run", "/TN", WINDOWS_TASK]]
				: ["systemctl", ["--user", "start", SYSTEMD_UNIT]];
	const r = await env.run(cmd, args);
	return {
		ok: r.ok,
		why: r.ok ? "" : firstLine(r.stderr || r.stdout).slice(0, 200) || "failed",
	};
}

export async function restartService(
	env: ServiceEnv,
): Promise<{ ok: boolean; why: string }> {
	const rec = await readServiceRecordAsync(env.stateDir);
	if (!rec) return { ok: false, why: "no service installed" };
	if (rec.kind === "schtasks") {
		await env.run("schtasks", ["/End", "/TN", WINDOWS_TASK]);
		await stopDaemonHere(env);
		const r = await env.run("schtasks", ["/Run", "/TN", WINDOWS_TASK]);
		return {
			ok: r.ok,
			why: r.ok
				? ""
				: firstLine(r.stderr || r.stdout).slice(0, 200) || "failed",
		};
	}
	const [cmd, args]: [string, string[]] =
		rec.kind === "launchd"
			? ["launchctl", ["kickstart", "-k", launchdTarget(env)]]
			: ["systemctl", ["--user", "restart", SYSTEMD_UNIT]];
	const r = await env.run(cmd, args);
	return {
		ok: r.ok,
		why: r.ok ? "" : firstLine(r.stderr || r.stdout).slice(0, 200) || "failed",
	};
}

export async function removeService(env: ServiceEnv): Promise<string | null> {
	const rec = readServiceRecord(env.stateDir);
	if (!rec) return null;
	if (rec.kind === "launchd")
		await env.run("launchctl", ["bootout", launchdTarget(env)]);
	else if (rec.kind === "schtasks") {
		await env.run("schtasks", ["/End", "/TN", WINDOWS_TASK]);
		await env.run("schtasks", ["/Delete", "/TN", WINDOWS_TASK, "/F"]);
		await stopDaemonHere(env);
		rmSync(join(env.stateDir, "service-task.xml"), { force: true });
	} else
		await env.run("systemctl", ["--user", "disable", "--now", SYSTEMD_UNIT]);
	rmSync(rec.file, { force: true });
	if (rec.kind === "systemd")
		await env.run("systemctl", ["--user", "daemon-reload"]);
	rmSync(recordPath(env.stateDir), { force: true });
	return rec.file;
}

export type ServiceRepair = "missing" | "outdated" | "stopped";

export async function serviceNeedsRepair(
	env: ServiceEnv,
): Promise<ServiceRepair | null> {
	const rec = readServiceRecord(env.stateDir);
	const kind = PLATFORM_KIND[env.platform];
	if (!rec || !kind) return null;
	const file = serviceFile(env, kind);
	if (!existsSync(file)) return "missing";
	if (rec.kind !== kind || rec.file !== file) return "outdated";
	if (!readFileSync(file).equals(serviceBytes(env, kind))) return "outdated";
	const status = await serviceStatus(env);
	return status?.loaded === false || status?.running === false
		? "stopped"
		: null;
}

export interface ServiceStatus {
	kind: ServiceKind;
	file: string;
	fileExists: boolean;
	inspectionError?: string;
	loaded: boolean | null;
	running: boolean | null;
	pid: number | null;
	args: string[];
}

// schtasks translates its labels and states, so other text means unknown.
const taskRunning = (status: string | undefined): boolean | null =>
	status === "Running"
		? true
		: /^(Ready|Disabled|Queued|Could not start)$/.test(status ?? "")
			? false
			: null;

export async function serviceStatus(
	env: ServiceEnv,
): Promise<ServiceStatus | null> {
	const rec = readServiceRecord(env.stateDir);
	if (!rec) return null;
	const fileExists = existsSync(rec.file);
	const text = fileExists ? decodeService(readFileSync(rec.file)) : "";
	let loaded: boolean | null = null;
	let running: boolean | null = null;
	let pid: number | null = null;
	let err = "";
	let args: string[];
	if (rec.kind === "schtasks") {
		const r = await env.run("schtasks", [
			"/Query",
			"/TN",
			WINDOWS_TASK,
			"/FO",
			"LIST",
		]);
		const status = /^Status:\s*(.+)$/im.exec(r.stdout)?.[1]?.trim();
		loaded = r.ok
			? true
			: /cannot find|does not exist/i.test(r.stderr)
				? false
				: null;
		running = loaded ? taskRunning(status) : loaded;
		err = loaded
			? "schtasks did not report a known task state"
			: firstLine(r.stderr || r.stdout) || "schtasks /Query failed";
		args = launcherArgs(text);
	} else if (rec.kind === "launchd") {
		const r = await env.run("launchctl", ["print", launchdTarget(env)]);
		loaded = r.ok
			? true
			: /could not find service/i.test(r.stderr)
				? false
				: null;
		running =
			loaded === null
				? null
				: loaded && /^\s*state = (\S+)/m.exec(r.stdout)?.[1] === "running";
		const p = Number(/^\s*pid = (\d+)/m.exec(r.stdout)?.[1]);
		pid = Number.isInteger(p) && p > 0 ? p : null;
		err = firstLine(r.stderr || r.stdout) || "launchctl print failed";
		args = plistArgs(text);
	} else {
		const r = await env.run("systemctl", [
			"--user",
			"show",
			SYSTEMD_UNIT,
			"-p",
			"LoadState",
			"-p",
			"ActiveState",
			"-p",
			"MainPID",
		]);
		const prop = (k: string) =>
			new RegExp(`^${k}=(.*)$`, "m").exec(r.stdout)?.[1];
		const loadState = prop("LoadState");
		loaded =
			loadState && (r.ok || loadState === "not-found")
				? loadState === "loaded"
				: null;
		running =
			loaded === null ? null : loaded && prop("ActiveState") === "active";
		const p = Number(prop("MainPID"));
		pid = p > 0 ? p : null;
		err = firstLine(r.stderr) || "systemctl show did not return LoadState";
		args = unitArgs(text);
	}
	return {
		kind: rec.kind,
		file: rec.file,
		fileExists,
		...(running === null && { inspectionError: err }),
		loaded,
		running,
		pid,
		args,
	};
}

export function launcherArgs(launcher: string): string[] {
	const line = /^' args: (.*)$/m.exec(launcher)?.[1];
	try {
		const args = line ? JSON.parse(line) : [];
		return Array.isArray(args) ? args.map(String) : [];
	} catch {
		return [];
	}
}

export function plistArgs(plist: string): string[] {
	const arr = /<key>ProgramArguments<\/key>\s*<array>([\s\S]*?)<\/array>/.exec(
		plist,
	)?.[1];
	if (!arr) return [];
	return [...arr.matchAll(/<string>([\s\S]*?)<\/string>/g)].map((m) =>
		m[1]!
			.replace(/&quot;/g, '"')
			.replace(/&lt;/g, "<")
			.replace(/&gt;/g, ">")
			.replace(/&amp;/g, "&"),
	);
}

export function unitArgs(unit: string): string[] {
	const line = /^ExecStart=(.*)$/m.exec(unit)?.[1];
	if (!line) return [];
	return [...line.matchAll(/"((?:[^"\\]|\\.)*)"|(\S+)/g)].map((m) =>
		m[1] !== undefined
			? m[1].replace(/\\(.)/g, "$1").replace(/%%/g, "%")
			: m[2]!,
	);
}
