import { execFile } from "node:child_process";
import { defined } from "../util.ts";

export type PresenceOutcome = "granted" | "denied" | "unavailable" | "timeout";

export interface PresenceProvider {
	readonly method: string;
	available(): Promise<boolean>;
	verify(
		reason: string,
		opts: { signal: AbortSignal; timeoutMs: number },
	): Promise<PresenceOutcome>;
}

interface Run {
	code: number | null;
	stdout: string;
	aborted: boolean;
}

function run(
	file: string,
	args: string[],
	opts: { signal?: AbortSignal; timeoutMs: number; env?: NodeJS.ProcessEnv },
): Promise<Run> {
	return new Promise((resolve) => {
		try {
			execFile(
				file,
				args,
				{
					timeout: opts.timeoutMs,
					maxBuffer: 64 * 1024,
					windowsHide: true,
					...defined({ signal: opts.signal, env: opts.env }),
				},
				(err, stdout) => {
					const e = err as (NodeJS.ErrnoException & { code?: unknown }) | null;
					resolve({
						code: e ? (typeof e.code === "number" ? e.code : null) : 0,
						stdout: String(stdout ?? ""),
						aborted:
							opts.signal?.aborted === true ||
							Boolean((e as { killed?: boolean } | null)?.killed),
					});
				},
			);
		} catch {
			resolve({ code: null, stdout: "", aborted: false });
		}
	});
}

export function promptText(text: string, max = 300): string {
	const clean = [...text.replace(/\s+/g, " ")]
		.filter((c) => {
			const n = c.codePointAt(0) ?? 0;
			return n >= 0x20 && n !== 0x7f && !(n >= 0x80 && n < 0xa0);
		})
		.join("")
		.trim();
	return clean.length > max ? `${clean.slice(0, max - 1)}…` : clean;
}

export const MAC_SCRIPT = `ObjC.import('LocalAuthentication');
ObjC.import('Foundation');
function run(argv) {
  var ctx = $.LAContext.alloc.init;
  var err = Ref();
  if (!ctx.canEvaluatePolicyError(2, err)) {
    var c = err[0] && !err[0].isNil() ? Number(err[0].code) : -1000;
    return JSON.stringify({ ok: false, code: c, probe: true });
  }
  if (argv[2] === 'probe') return JSON.stringify({ ok: true, probe: true });
  ctx.localizedCancelTitle = 'Deny';
  var out = { ok: false, code: null };
  var done = false;
  ctx.evaluatePolicyLocalizedReasonReply(2, argv[0], function (ok, e) {
    out.ok = !!ok;
    out.code = e && !e.isNil() ? Number(e.code) : null;
    done = true;
  });
  var deadline = Date.now() + Number(argv[1] || 120000);
  while (!done && Date.now() < deadline)
    $.NSRunLoop.currentRunLoop.runUntilDate($.NSDate.dateWithTimeIntervalSinceNow(0.1));
  if (!done) {
    ctx.invalidate;
    return JSON.stringify({ ok: false, code: -9, timeout: true });
  }
  return JSON.stringify(out);
}`;

const OSASCRIPT = "/usr/bin/osascript";

export function macOutcome(r: {
	ok?: boolean;
	code?: number | null;
	timeout?: boolean;
}): PresenceOutcome {
	if (r.ok) return "granted";
	if (r.timeout) return "timeout";
	switch (r.code) {
		case -1:
		case -2:
			return "denied";
		case -9:
			return "timeout";
		default:
			return "unavailable";
	}
}

function parse(stdout: string): Record<string, unknown> | null {
	try {
		const line = stdout.trim().split("\n").at(-1) ?? "";
		const v = JSON.parse(line);
		return v && typeof v === "object" ? v : null;
	} catch {
		return null;
	}
}

const macProvider: PresenceProvider = {
	method: "Touch ID",
	async available() {
		const r = await run(
			OSASCRIPT,
			["-l", "JavaScript", "-e", MAC_SCRIPT, "", "0", "probe"],
			{ timeoutMs: 5000 },
		);
		return parse(r.stdout)?.ok === true;
	},
	async verify(reason, { signal, timeoutMs }) {
		const r = await run(
			OSASCRIPT,
			[
				"-l",
				"JavaScript",
				"-e",
				MAC_SCRIPT,
				promptText(reason),
				String(timeoutMs),
			],
			{ signal, timeoutMs: timeoutMs + 5000 },
		);
		if (r.aborted) return "timeout";
		const v = parse(r.stdout);
		if (!v) return "unavailable";
		return macOutcome(v as { ok?: boolean; code?: number; timeout?: boolean });
	},
};

const WIN_SCRIPT = `$ErrorActionPreference = 'Stop'
Add-Type -AssemblyName System.Runtime.WindowsRuntime
$asTask = ([System.WindowsRuntimeSystemExtensions].GetMethods() | Where-Object { $_.Name -eq 'AsTask' -and $_.GetParameters().Count -eq 1 -and $_.GetParameters()[0].ParameterType.Name -eq 'IAsyncOperation\`1' })[0]
function Await($op, $type) { $t = $asTask.MakeGenericMethod($type).Invoke($null, @($op)); $t.Wait() | Out-Null; $t.Result }
$v = [Windows.Security.Credentials.UI.UserConsentVerifier, Windows.Security.Credentials.UI, ContentType = WindowsRuntime]
$a = Await ($v::CheckAvailabilityAsync()) ([Windows.Security.Credentials.UI.UserConsentVerifierAvailability])
if ($env:PULSAR_PRESENCE_PROBE -eq '1' -or "$a" -ne 'Available') { Write-Output "$a"; exit 0 }
$r = Await ($v::RequestVerificationAsync($env:PULSAR_PRESENCE_REASON)) ([Windows.Security.Credentials.UI.UserConsentVerificationResult])
Write-Output "$r"`;

export function windowsOutcome(word: string): PresenceOutcome {
	switch (word.trim()) {
		case "Verified":
			return "granted";
		case "Canceled":
		case "RetriesExhausted":
			return "denied";
		default:
			return "unavailable";
	}
}

function powershell(
	reason: string,
	probe: boolean,
	opts: { signal?: AbortSignal; timeoutMs: number },
) {
	return run(
		"powershell.exe",
		["-NoProfile", "-NonInteractive", "-Command", WIN_SCRIPT],
		{
			...opts,
			env: {
				...process.env,
				PULSAR_PRESENCE_REASON: reason,
				PULSAR_PRESENCE_PROBE: probe ? "1" : "0",
			},
		},
	);
}

const windowsProvider: PresenceProvider = {
	method: "Windows Hello",
	async available() {
		const r = await powershell("", true, { timeoutMs: 10_000 });
		return r.stdout.trim().split(/\s+/).at(-1) === "Available";
	},
	async verify(reason, { signal, timeoutMs }) {
		const r = await powershell(promptText(reason), false, {
			signal,
			timeoutMs,
		});
		if (r.aborted) return "timeout";
		return windowsOutcome(r.stdout.trim().split(/\s+/).at(-1) ?? "");
	},
};

const POLKIT_ACTION = "dev.pulsar.confirm";

//@ verify
//@ ensures \result === "granted" <==> code === 0
//@ ensures code === null ==> \result === "unavailable"
export function polkitOutcome(code: number | null): PresenceOutcome {
	if (code === 0) return "granted";
	if (code === 1 || code === 3) return "denied";
	return "unavailable";
}

const linuxProvider: PresenceProvider = {
	method: "polkit",
	async available() {
		if (process.env.SSH_CONNECTION || process.env.SSH_TTY) return false;
		if (!process.env.DISPLAY && !process.env.WAYLAND_DISPLAY) return false;
		const r = await run("pkaction", ["--action-id", POLKIT_ACTION], {
			timeoutMs: 5000,
		});
		return r.code === 0;
	},
	async verify(reason, { signal, timeoutMs }) {
		const r = await run(
			"pkcheck",
			[
				"--action-id",
				POLKIT_ACTION,
				"--process",
				String(process.pid),
				"--allow-user-interaction",
				"--detail",
				"action",
				promptText(reason),
			],
			{ signal, timeoutMs },
		);
		if (r.aborted) return "timeout";
		return polkitOutcome(r.code);
	},
};

export function nativeProvider(
	platform: NodeJS.Platform = process.platform,
	env: NodeJS.ProcessEnv = process.env,
): PresenceProvider | null {
	if (env.PULSAR_NATIVE_PRESENCE === "off") return null;
	if (platform === "darwin") return macProvider;
	if (platform === "win32") return windowsProvider;
	if (platform === "linux") return linuxProvider;
	return null;
}
