import { exec } from "./exec.ts";
import { lazyCrypto } from "./lazy.ts";
import type { Agent } from "./types.ts";

const PANE = /^%\d{1,9}$/;

export function isPane(s: unknown): s is string {
	return typeof s === "string" && PANE.test(s);
}

const KEY = /^[A-Za-z0-9][A-Za-z0-9-]{0,15}$/;

export interface TmuxOptions {
	socket?: string;
	timeoutMs?: number;
}

export type TmuxResult = { ok: true } | { ok: false; error: string };

function tmux(args: string[], opts: TmuxOptions = {}, stdin?: string) {
	return exec("tmux", [...(opts.socket ? ["-L", opts.socket] : []), ...args], {
		lane: "user",
		stdin,
		timeoutMs: opts.timeoutMs ?? 3000,
	});
}

export async function paneOf(
	agent: Agent,
	opts: TmuxOptions = {},
): Promise<string | null> {
	if (agent.meta.sessionFrom === "native-resume") return null;
	if (isPane(agent.meta.tmux)) return agent.meta.tmux;
	const { driverFor } = await import("./harnesses/index.ts");
	const pane = await driverFor(agent.harness)?.tmuxPane?.(agent);
	if (isPane(pane)) return pane;
	if (!agent.pid) return null;
	const { processSnapshot } = await import("./processes.ts");
	const table = await processSnapshot(2000, "user");
	return paneOfPid(agent.pid, (p) => table.get(p)?.ppid, opts);
}

const PANE_HOPS = 6;

export async function paneRoots(opts: TmuxOptions = {}) {
	const r = await tmux(
		["list-panes", "-a", "-F", "#{pane_id} #{pane_pid}"],
		opts,
	);
	if (!r.ok) return new Map<number, string>();
	const byPid = new Map<number, string>();
	for (const line of r.stdout.split("\n")) {
		const [id, p] = line.trim().split(" ");
		if (isPane(id) && Number(p) > 0) byPid.set(Number(p), id);
	}
	return byPid;
}

type InputOptions = TmuxOptions & { rootPid?: number };

async function targetedInput(
	pane: string,
	command: string,
	opts: InputOptions,
	bracketed = false,
): Promise<TmuxResult> {
	if (!isPane(pane)) return { ok: false, error: `not a tmux pane: ${pane}` };
	let condition = "#{==:#{synchronize-panes},0}";
	if (opts.rootPid !== undefined) {
		condition =
			"#{&&:#{==:#{synchronize-panes},0},#{&&:#{==:#{pane_dead},0},#{==:#{pane_in_mode},0}}}";
		if (!Number.isSafeInteger(opts.rootPid) || opts.rootPid < 1)
			return { ok: false, error: "invalid tmux pane process" };
		condition = `#{&&:${condition},#{==:#{pane_pid},${opts.rootPid}}}`;
	}
	if (bracketed) condition = `#{&&:${condition},#{bracket_paste_flag}}`;
	const result = await tmux(
		[
			"if-shell",
			"-F",
			"-t",
			pane,
			condition,
			command,
			"display-message -p refused",
		],
		opts,
	);
	if (!result.ok) return { ok: false, error: result.error ?? "tmux failed" };
	return result.stdout.trim() === "refused"
		? {
				ok: false,
				error: "The pane is synchronized or its input target changed.",
			}
		: { ok: true };
}

async function paste(
	pane: string,
	text: string,
	opts: InputOptions,
	bracketed: boolean,
): Promise<TmuxResult> {
	const buffer = `pulsar-${lazyCrypto().randomUUID()}`;
	const loaded = await tmux(["load-buffer", "-b", buffer, "-"], opts, text);
	if (!loaded.ok) return { ok: false, error: loaded.error ?? "tmux failed" };
	try {
		return await targetedInput(
			pane,
			`paste-buffer -r ${bracketed ? "-p " : ""}-d -b ${buffer} -t ${pane}`,
			opts,
			bracketed,
		);
	} finally {
		await tmux(["delete-buffer", "-b", buffer], opts);
	}
}

export async function pasteText(
	pane: string,
	pid: number,
	text: string,
	opts: TmuxOptions = {},
) {
	if (!isPane(pane) || !Number.isSafeInteger(pid) || pid < 1) return false;
	return (await paste(pane, text, { ...opts, rootPid: pid }, true)).ok;
}

export async function paneOfPid(
	pid: number,
	parentOf: (pid: number) => number | undefined,
	opts: TmuxOptions = {},
): Promise<string | null> {
	const byPid = await paneRoots(opts);
	let p: number | undefined = pid;
	for (let hops = 0; p && p > 1 && hops < PANE_HOPS; hops++) {
		const pane = byPid.get(p);
		if (pane) return pane;
		p = parentOf(p);
	}
	return null;
}

export async function writablePanePid(
	pane: string,
	opts: TmuxOptions = {},
): Promise<number | null> {
	if (!isPane(pane)) return null;
	const r = await tmux(
		[
			"display-message",
			"-p",
			"-t",
			pane,
			"#{pane_pid} #{pane_dead} #{synchronize-panes} #{pane_in_mode}",
		],
		opts,
	);
	const match = r.ok && /^(\d+) 0 0 0$/.exec(r.stdout.trim());
	return match ? Number(match[1]) : null;
}

export async function paneContainsPid(
	pane: string,
	targetPid: number,
	opts: TmuxOptions = {},
): Promise<number | null> {
	const rootPid = await writablePanePid(pane, opts);
	if (!rootPid) return null;
	if (rootPid === targetPid) return rootPid;
	const { processSnapshot } = await import("./processes.ts");
	const table = await processSnapshot(2000, "user");
	let p: number | undefined = targetPid;
	for (let hops = 0; p && p > 1 && hops < PANE_HOPS; hops++) {
		if (p === rootPid) return rootPid;
		p = table.get(p)?.ppid;
	}
	return null;
}

export async function panePid(
	pane: string,
	opts: TmuxOptions = {},
): Promise<number | null> {
	if (!isPane(pane)) return null;
	const r = await tmux(
		["display-message", "-p", "-t", pane, "#{pane_pid}"],
		opts,
	);
	const pid = Number(r.stdout.trim());
	return r.ok && Number.isInteger(pid) && pid > 0 ? pid : null;
}

export async function sendKeys(
	pane: string,
	input: { text: string } | { keys: string[] },
	opts: InputOptions = {},
): Promise<TmuxResult> {
	if (!isPane(pane)) return { ok: false, error: `not a tmux pane: ${pane}` };
	if ("text" in input) {
		if (!input.text) return { ok: true };
		return paste(pane, input.text, opts, false);
	}
	const bad = input.keys.find((k) => !KEY.test(k));
	if (bad !== undefined || input.keys.length === 0)
		return { ok: false, error: `not a tmux key name: ${bad ?? "(none)"}` };
	return targetedInput(
		pane,
		`send-keys -t ${pane} -- ${input.keys.join(" ")}`,
		opts,
	);
}

export async function capture(
	pane: string,
	opts: TmuxOptions & { lines?: number; ansi?: boolean } = {},
): Promise<string | null> {
	if (!isPane(pane)) return null;
	const back = Math.max(0, Math.min(10_000, Math.floor(opts.lines ?? 0)));
	const r = await tmux(
		[
			"capture-pane",
			"-p",
			"-J",
			...(opts.ansi ? ["-e"] : []),
			"-t",
			pane,
			"-S",
			`-${back}`,
		],
		opts,
	);
	return r.ok ? r.stdout : null;
}

const SESSION = /^[A-Za-z0-9_-]{1,64}$/;

export async function newSession(
	name: string,
	dir: string,
	argv: string[],
	opts: TmuxOptions & { width?: number; height?: number } = {},
): Promise<{ ok: true; pane: string } | { ok: false; error: string }> {
	if (!SESSION.test(name))
		return { ok: false, error: `not a session name: ${name}` };
	if (argv.length === 0) return { ok: false, error: "no command" };
	const r = await tmux(
		[
			"new-session",
			"-d",
			"-s",
			name,
			"-c",
			dir,
			"-x",
			String(opts.width ?? 200),
			"-y",
			String(opts.height ?? 50),
			"-P",
			"-F",
			"#{pane_id}",
			"--",
			...argv,
		],
		{ ...opts, timeoutMs: opts.timeoutMs ?? 10_000 },
	);
	const pane = r.stdout.trim();
	if (!r.ok || !isPane(pane))
		return {
			ok: false,
			error: (r.stderr || r.error || "tmux failed").trim().slice(0, 300),
		};
	return { ok: true, pane };
}

export async function killSession(
	name: string,
	opts: TmuxOptions = {},
): Promise<TmuxResult> {
	if (!SESSION.test(name))
		return { ok: false, error: `not a session name: ${name}` };
	const r = await tmux(["kill-session", "-t", `=${name}`], opts);
	return r.ok ? { ok: true } : { ok: false, error: r.error ?? "tmux failed" };
}

export async function sendRawBytes(
	pane: string,
	data: string,
	opts: InputOptions = {},
): Promise<TmuxResult> {
	if (!isPane(pane)) return { ok: false, error: `not a tmux pane: ${pane}` };
	const buf = Buffer.from(data, "utf8");
	if (buf.length === 0) return { ok: true };
	const CHUNK = 128;
	for (let i = 0; i < buf.length; i += CHUNK) {
		const hex: string[] = [];
		const end = Math.min(buf.length, i + CHUNK);
		for (let j = i; j < end; j++) {
			hex.push(buf[j]!.toString(16).padStart(2, "0"));
		}
		const r = await targetedInput(
			pane,
			["send-keys", "-H", "-t", pane, ...hex].join(" "),
			opts,
		);
		if (!r.ok) return r;
	}
	return { ok: true };
}

export async function resizePane(
	pane: string,
	cols: number,
	rows: number,
	opts: TmuxOptions = {},
): Promise<TmuxResult> {
	if (!isPane(pane)) return { ok: false, error: `not a tmux pane: ${pane}` };
	const c = Math.max(20, Math.min(400, Math.floor(cols)));
	const r = Math.max(5, Math.min(150, Math.floor(rows)));
	const res = await tmux(
		["resize-window", "-t", pane, "-x", String(c), "-y", String(r)],
		opts,
	);
	return res.ok
		? { ok: true }
		: { ok: false, error: res.error ?? "tmux failed" };
}

export async function sessionOfPane(
	pane: string,
	opts: TmuxOptions = {},
): Promise<string | null> {
	if (!isPane(pane)) return null;
	const r = await tmux(
		["display-message", "-p", "-t", pane, "#{session_name}"],
		opts,
	);
	const name = r.stdout.trim();
	return r.ok && name ? name : null;
}

export async function pipePaneStart(
	pane: string,
	logPath: string,
	opts: TmuxOptions = {},
): Promise<TmuxResult> {
	if (!isPane(pane)) return { ok: false, error: `not a tmux pane: ${pane}` };
	const safe = logPath.replaceAll("'", "'\\''");
	const r = await tmux(
		["pipe-pane", "-o", "-t", pane, `cat >> '${safe}'`],
		opts,
	);
	return r.ok ? { ok: true } : { ok: false, error: r.error ?? "tmux failed" };
}

export async function pipePaneStop(
	pane: string,
	opts: TmuxOptions = {},
): Promise<TmuxResult> {
	if (!isPane(pane)) return { ok: false, error: `not a tmux pane: ${pane}` };
	const r = await tmux(["pipe-pane", "-t", pane], opts);
	return r.ok ? { ok: true } : { ok: false, error: r.error ?? "tmux failed" };
}
