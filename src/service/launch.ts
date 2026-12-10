import { createHash } from "node:crypto";
import { mkdtemp, readFile, realpath, rm, stat } from "node:fs/promises";
import { homedir as osHome, tmpdir, userInfo } from "node:os";
import {
	basename,
	dirname,
	isAbsolute,
	join,
	relative,
	resolve,
} from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import { canonicalJson, sha256hex } from "../canonical.ts";
import { bundledCliEntry } from "../client.ts";
import { exec } from "../exec.ts";
import { runGit, worktreeRoot } from "../git-write.ts";
import { ACP_PROVIDERS } from "../harnesses/acp-catalog.ts";
import { validAcpModeId } from "../harnesses/acp-controls.ts";
import { ACP_LAUNCH_AUTH_ENV } from "../harnesses/acp-identity.ts";
import { launchable } from "../harnesses/catalog.ts";
import { driverFor } from "../harnesses/index.ts";
import { piAgentDir } from "../harnesses/pi-paths.ts";
import type {
	CommandCatalog,
	LaunchHarness,
	LaunchOptions,
	LaunchParams,
	LaunchProject,
	LaunchRefs,
	LaunchSettings,
	LaunchState,
} from "../http/wire.ts";
import { processSnapshot } from "../processes.ts";
import { RpcError } from "../rpc.ts";
import { getPath } from "../setup/files.ts";
import type { Store } from "../store.ts";
import { capture, newSession, panePid, type TmuxOptions } from "../tmux.ts";
import type { Agent, ReceiptState } from "../types.ts";
import { isFolderGuess } from "../types.ts";
import type { Acting, VerifiedUser } from "./acting.ts";
import { type Principal, principalLabel } from "./caller.ts";
import type { EventBus } from "./events.ts";
import { LIMITS } from "./limits.ts";
import type { Registry } from "./registry.ts";
import { archiveAddress } from "./session-history.ts";
import {
	copyDetectedEnvFiles,
	detectEnvFiles,
	runConfiguredSetupCommand,
} from "./workspace-detect.ts";

/**
 * Starting agents from the app (`agents.launch`, an acting op).
 *
 * The home node starts the harness in a new detached tmux session through
 * the operator's login shell (`$SHELL -lic "exec <harness>"`), so it gets
 * the PATH and environment of a terminal, not the daemon's (launchd and
 * systemd give the daemon a bare one). The app can request provider settings
 * through the managed bridge. The launcher passes no permission bypass flags.
 *
 * The op returns as soon as the request checks out (federation gives a
 * relayed act a few seconds); the launch then goes on here and reports each
 * step as a `launch` event: worktree, starting, waiting, sending, done or
 * failed. The first message goes out only once the agent registered with
 * Pulsar and is ready: typed earlier, a TUI drops it. A dialog in the new
 * terminal (Claude's and Codex's folder trust) is shown as "Waiting in the
 * terminal" and the message waits until the operator answers it on that
 * machine. Nothing is sent on a timeout.
 *
 * A launch on another machine runs on its home node; this node follows it
 * there (`launch.status` reads) and repeats its steps as local events, with
 * pool addresses.
 */

/** What the app can start, and the fixed command that starts it. */
export const LAUNCH_HARNESSES = Object.fromEntries(
	launchable.map((h) => [h.id, h]),
) as Record<LaunchHarness, (typeof launchable)[number]>;
const HARNESS_IDS = launchable.map((h) => h.id);
const ACP_BINARIES = new Map<LaunchHarness, string>(
	ACP_PROVIDERS.map(({ id, binary }) => [id, binary]),
);

/** Native OMP also exposes steering and directly addressable child sessions. */
function preferredAcpBinary(id: LaunchHarness) {
	return id === "omp" ? undefined : ACP_BINARIES.get(id);
}

const shellQuote = (arg: string) => `'${arg.replaceAll("'", "'\\''")}'`;

/** The program run by the login shell in a new tmux pane. */
export function harnessCommand(
	h: LaunchHarness,
	resumeArgs?: string[],
	forceNative = false,
	extension?: string,
): string {
	const entry = LAUNCH_HARNESSES[h];
	const nativeExt = extension && (h === "pi" || h === "omp");
	const nativeCommand = (argv: string[]) =>
		`exec ${(nativeExt && argv[0] === entry.bin ? [...argv, "--extension", extension] : argv).map(shellQuote).join(" ")}`;
	// A provider session ID is opaque. Quote each argument for the login shell.
	if (resumeArgs) return nativeCommand(resumeArgs);
	const acp = `exec pulsar acp ${entry.id}`;
	if ("managed" in entry) return acp;
	const native = nativeExt ? nativeCommand([entry.bin]) : `exec ${entry.bin}`;
	if (forceNative) return native;
	const binary = preferredAcpBinary(h);
	// Use this pane's PATH so launch remains correct after a cached options
	// probe or when the login shell chooses a different PATH in this folder.
	// Keep the selection script portable across login shells.
	return binary
		? `exec /bin/sh -c ${shellQuote(`case "$(command -v pulsar 2>/dev/null):$(command -v ${binary} 2>/dev/null)" in /*:/*) ${acp} ;; *) ${native} ;; esac`)}`
		: native;
}

/** Native pi/OMP need a local extension to accept input and acknowledge delivery. */
async function launchExtension(
	harness: LaunchHarness,
	cwd: string,
): Promise<string | undefined> {
	if (harness !== "pi" && harness !== "omp") return;
	const cli = await bundledCliEntry();
	const extension = cli.endsWith(".js")
		? join(dirname(cli), "extension.js")
		: fileURLToPath(new URL("../../dist/extension.js", import.meta.url));
	if (!(await stat(extension).catch(() => null))?.isFile()) return;
	const dir = piAgentDir(harness);
	try {
		if (harness === "pi") {
			if (await piExtensionConfigured([join(cwd, ".pi"), dir], extension))
				return;
		} else {
			const lock = await launchConfig(
				join(dirname(dir), "plugins", "omp-plugins.lock.json"),
			);
			if (getPath(lock, ["plugins", "pulsar"]) !== undefined) return;
		}
		return extension;
	} catch {
		// An invalid or unreadable config does not prove the extension is absent.
	}
}

async function launchConfig(file: string): Promise<unknown> {
	try {
		return JSON.parse(await readFile(file, "utf8"));
	} catch (error) {
		if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
		return null;
	}
}

function piLocalPath(dir: string, source: string): string {
	return resolve(
		dir,
		source.startsWith("~/") ? join(homedir(), source.slice(2)) : source,
	);
}

/** Respect exact package installs and explicit resource filters in both pi scopes. */
export async function piExtensionConfigured(dirs: string[], extension: string) {
	const bundle = await realpath(extension);
	for (const dir of dirs) {
		const config = await launchConfig(join(dir, "settings.json"));
		const packages = getPath(config, ["packages"]);
		for (const item of Array.isArray(packages) ? packages : []) {
			const source =
				typeof item === "string" ? item : getPath(item, ["source"]);
			if (typeof source !== "string" || !source) continue;
			if (
				/^npm:pulsar(?:@[^\s]+)?$/.test(source) ||
				/^(?:git:)?(?:https:\/\/)?github\.com\/yocontra\/pulsar(?:\.git)?(?:[@#][^\s]+)?$/.test(
					source,
				)
			)
				return true;
			const manifest = await launchConfig(
				join(piLocalPath(dir, source), "package.json"),
			).catch(() => null);
			if (getPath(manifest, ["name"]) === "pulsar") return true;
		}
		const paths = getPath(config, ["extensions"]);
		for (const entry of Array.isArray(paths) ? paths : []) {
			if (typeof entry !== "string" || !entry) continue;
			// Both an explicit inclusion and an explicit exclusion take precedence.
			const source = entry.startsWith("!") ? entry.slice(1) : entry;
			if (
				(await realpath(piLocalPath(dir, source)).catch(() => null)) === bundle
			)
				return true;
		}
	}
	return false;
}

/**
 * Dialogs a harness shows in its terminal before it takes a prompt. While
 * one shows, the launch waits for the operator to answer it there.
 */
const DIALOGS: { re: RegExp; what: string }[] = [
	{
		re: /trust (the files in |the contents of )?this (folder|directory)/i,
		what: "folder trust",
	},
	{ re: /Do you trust/i, what: "folder trust" },
	{ re: /a project you created or one you trust/i, what: "folder trust" },
	{ re: /Yes, I trust this folder/i, what: "folder trust" },
];

/** The dialog a pane shows, if any. */
export function terminalDialog(text: string): string | null {
	// Only what is on screen now: the last lines, not old scrollback.
	const tail = text.trimEnd().split("\n").slice(-25).join("\n");
	return DIALOGS.find((d) => d.re.test(tail))?.what ?? null;
}

/** The operator's home folder (`~`): HOME, as their shell sees it. */
const homedir = () => process.env.HOME || osHome();

/**
 * Lists the harnesses a login shell finds, one marked line each
 * (`PULSAR_BIN:<executable>:<path>`), so what rc files print (a banner, a
 * terminal's escape codes on the same line) can't hide one. Constant: no
 * input goes in.
 */
const PROBE_BINARIES = new Set([
	"pulsar",
	...HARNESS_IDS.map((h) => LAUNCH_HARNESSES[h].bin),
	...ACP_BINARIES.values(),
]);
const PROBE_SCRIPT = `exec /bin/sh -c 'for c in ${[...PROBE_BINARIES].join(" ")}; do p=$(command -v "$c" 2>/dev/null) && printf "\\nPULSAR_BIN:%s:%s\\n" "$c" "$p"; done; exit 0'`;

/** Terminal escapes: OSC (`ESC ] ... BEL` or `ESC \\`) and CSI sequences. */
const ESCAPES =
	// biome-ignore lint/suspicious/noControlCharactersInRegex: escape codes are control characters
	/\x1b\][^\x07\x1b]*(?:\x07|\x1b\\)|\x1b\[[0-?]*[ -/]*[@-~]|\x1b[@-_]/g;

/** The executables a probe's output lists with an absolute path. */
export function parseProbe(stdout: string): Set<string> {
	const ids = new Set<string>();
	const text = stdout.replace(ESCAPES, "");
	for (const m of text.matchAll(/PULSAR_BIN:([a-z][a-z0-9-]*):(\/[^\r\n]*)/g)) {
		const bin = m[1]!;
		if (PROBE_BINARIES.has(bin) && isAbsolute(m[2]!.trim())) ids.add(bin);
	}
	return ids;
}

/** Folder names safe in a path: a branch `feat/x` becomes `feat-x`. */
function slug(s: string): string {
	return (
		s
			.replace(/[^A-Za-z0-9._-]+/g, "-")
			.replace(/^[-.]+|[-.]+$/g, "")
			.slice(0, 80) || "worktree"
	);
}

const NONCE = /^[A-Za-z0-9_-]{8,64}$/;
const MAX_PATH = 4096;
const MAX_REF = 250;

function str(o: Record<string, unknown>, key: string, max: number) {
	const v = o[key];
	if (v === undefined) return undefined;
	if (typeof v !== "string" || v.length > max)
		throw new RpcError("bad_request", `launch: bad ${key}`);
	return v;
}

/**
 * Checks launch params as they arrive (a relayed act reaches the home node
 * unchecked). Unknown keys are refused: the challenge covers all of them.
 */
export function parseLaunchParams(raw: unknown): LaunchParams {
	if (!raw || typeof raw !== "object" || Array.isArray(raw))
		throw new RpcError("bad_request", "launch: params must be an object");
	const o = raw as Record<string, unknown>;
	const allowed = new Set([
		"nonce",
		"cwd",
		"harness",
		"workspace",
		"shared",
		"resumeSessionId",
		"branch",
		"base",
		"prompt",
		"name",
		"tags",
		"native",
		"model",
		"effort",
		"profile",
		"copyEnv",
		"parentAgentId",
		"lineageKind",
		"checkpointRef",
	]);
	for (const k of Object.keys(o))
		if (!allowed.has(k))
			throw new RpcError("bad_request", `launch: unknown ${k}`);
	const nonce = str(o, "nonce", 64);
	if (!nonce || !NONCE.test(nonce))
		throw new RpcError("bad_request", "launch: bad nonce");
	const cwd = str(o, "cwd", MAX_PATH)?.trim();
	if (!cwd || !(isAbsolute(cwd) || cwd === "~" || cwd.startsWith("~/")))
		throw new RpcError(
			"bad_request",
			"launch: the folder must be an absolute path",
		);
	const harness = o.harness;
	if (
		typeof harness !== "string" ||
		!HARNESS_IDS.includes(harness as LaunchHarness)
	)
		throw new RpcError("bad_request", "launch: unknown harness");
	if (o.shared !== undefined && typeof o.shared !== "boolean")
		throw new RpcError("bad_request", "shared must be a boolean");
	const workspace = o.workspace;
	if (workspace !== "current" && workspace !== "worktree")
		throw new RpcError("bad_request", "launch: bad workspace");
	const branch = str(o, "branch", MAX_REF)?.trim() || undefined;
	const base = str(o, "base", MAX_REF)?.trim() || undefined;
	if (workspace === "current" && (branch || base))
		throw new RpcError("bad_request", "launch: a branch needs a new worktree");
	for (const ref of [branch, base])
		if (ref !== undefined && (ref.startsWith("-") || /[\s\0]/.test(ref)))
			throw new RpcError("bad_request", `launch: bad branch name ${ref}`);
	const prompt = str(o, "prompt", LIMITS.maxBody);
	const name = str(o, "name", 80)?.trim() || undefined;
	let tags: string[] | undefined;
	if (o.tags !== undefined) {
		if (!Array.isArray(o.tags) || o.tags.length > 32)
			throw new RpcError("bad_request", "launch: bad tags");
		const cleaned = o.tags
			.map((t) => (typeof t === "string" ? t.trim().slice(0, 80) : ""))
			.filter(Boolean);
		if (cleaned.length !== o.tags.length)
			throw new RpcError(
				"bad_request",
				"launch: tags must be non-empty strings",
			);
		if (cleaned.length) tags = [...new Set(cleaned)];
	}
	const model = str(o, "model", 128);
	const effort = str(o, "effort", 128);
	const native = o.native === true;
	if (
		o.native !== undefined &&
		(!native ||
			"managed" in LAUNCH_HARNESSES[harness as LaunchHarness] ||
			o.resumeSessionId !== undefined ||
			model ||
			effort)
	)
		throw new RpcError(
			"bad_request",
			"Native fallback needs a native harness without managed settings",
		);
	for (const [key, value] of Object.entries({ model, effort })) {
		if (
			value !== undefined &&
			(!validAcpModeId(value) || value !== value.trim())
		)
			throw new RpcError("bad_request", `launch: bad ${key}`);
	}
	if ((model || effort) && !preferredAcpBinary(harness as LaunchHarness))
		throw new RpcError(
			"bad_request",
			"First-turn settings require a managed ACP launch",
		);
	if (o.copyEnv !== undefined && typeof o.copyEnv !== "boolean")
		throw new RpcError("bad_request", "copyEnv must be a boolean");
	const profile = str(o, "profile", 128)?.trim() || undefined;
	const parentAgentId = str(o, "parentAgentId", 256)?.trim() || undefined;
	const rawLineageKind = str(o, "lineageKind", 32);
	const checkpointRef = str(o, "checkpointRef", 256)?.trim() || undefined;
	if (
		rawLineageKind !== undefined &&
		rawLineageKind !== "spawn" &&
		rawLineageKind !== "fork" &&
		rawLineageKind !== "handoff"
	)
		throw new RpcError("bad_request", "launch: bad lineageKind");
	const resumeSessionId = str(o, "resumeSessionId", 200);
	if (
		resumeSessionId !== undefined &&
		(workspace !== "current" ||
			prompt ||
			name ||
			model ||
			effort ||
			!resumeSessionId ||
			resumeSessionId.includes("%2F") ||
			/\p{Cc}/u.test(resumeSessionId) ||
			(!ACP_BINARIES.has(harness as LaunchHarness) &&
				!driverFor(harness)?.nativeResume?.valid(resumeSessionId)))
	)
		throw new RpcError(
			"bad_request",
			"Cannot resume this session with the requested launch options",
		);
	return {
		nonce,
		cwd,
		harness: harness as LaunchHarness,
		workspace,
		...(o.shared === true && { shared: true }),
		...(native && { native: true }),
		...(resumeSessionId ? { resumeSessionId } : {}),
		...(branch ? { branch } : {}),
		...(base ? { base } : {}),
		...(prompt?.trim() ? { prompt } : {}),
		...(name ? { name } : {}),
		...(tags ? { tags } : {}),
		...(model ? { model } : {}),
		...(effort ? { effort } : {}),
		...(profile ? { profile } : {}),
		...(o.copyEnv !== undefined ? { copyEnv: o.copyEnv as boolean } : {}),
		...(parentAgentId ? { parentAgentId } : {}),
		...(rawLineageKind ? { lineageKind: rawLineageKind } : {}),
		...(checkpointRef ? { checkpointRef } : {}),
	};
}

/** What the launcher reads and how long it waits (tests shorten them). */
export interface LaunchTiming {
	pollMs: number;
	/** From start until the agent must be ready (no dialog showing). */
	readyMs: number;
	/** How long a dialog in the terminal may wait for the operator. */
	terminalMs: number;
	/** Unchanged pane reads before an agent with no status counts as ready. */
	quietPolls: number;
	/** A finished launch stays readable this long. */
	keepMs: number;
	/** How often a launch on another machine is read there. */
	followMs: number;
	/** How long the login shell may take to list installed harnesses. */
	probeMs: number;
	/** How long a read waits for it (under a relayed read's time limit). */
	probeWaitMs: number;
}

const TIMING: LaunchTiming = {
	pollMs: 500,
	readyMs: 120_000,
	terminalMs: 30 * 60_000,
	quietPolls: 4,
	keepMs: 30 * 60_000,
	followMs: 1500,
	probeMs: 30_000,
	probeWaitMs: 5000,
};

/** A read the home node answers for another node (federation `launch.*`). */
export type LaunchRead =
	| { op: "launch.status"; id: string }
	| { op: "launch.receipt"; nonce: string }
	| { op: "launch.options" }
	| { op: "launch.refs"; cwd: string };

export interface LaunchDeps {
	registry: Registry;
	events: EventBus;
	store: Store;
	acting: Acting;
	machineId: () => string;
	machine: () => string;
	/** Sends the first message as the operator; the receipt state it got. */
	send: (
		user: VerifiedUser,
		agentId: string,
		body: string,
		confirm?: boolean,
	) => Promise<ReceiptState | null>;
	commands?: (id: string) => Promise<CommandCatalog>;
	/**
	 * The launched agent showed up (a local id here; a pool address for a
	 * launch followed on another machine): the operator started it, so its
	 * finished and failed turns are worth a notification.
	 */
	onAgent?: (agentId: string) => void;
	shareAgent?: (agent: Agent, user: VerifiedUser) => void;
	onWorktreeCreated?: (
		worktreePath: string,
		checkpointRef: string,
	) => Promise<void>;
	/** Tests: a private tmux server (`-L`). */
	tmux?: TmuxOptions;
	/** Tests: the login shell (default: the operator's, from the passwd entry). */
	shell?: string;
	/** Tests: the command a harness starts with (default `exec <bin>`). */
	command?: (h: LaunchHarness, resumeArgs?: string[]) => string;
	savedSession?: (id: string) => Agent | undefined;
	timing?: Partial<LaunchTiming>;
}

interface Resume {
	args: string[];
	sessionFile?: string;
	lastProbe?: number;
	acp: boolean;
}

interface Running {
	resume?: Resume;
	state: LaunchState;
	params: LaunchParams;
	digest?: string;
}

interface LaunchReceipt {
	digest: string;
	state: LaunchState;
}

const RECEIPT_PREFIX = "launch:receipt:";
const RECEIPT_KEEP_MS = 7 * 24 * 60 * 60_000;

function launchId(login: string, nonce: string) {
	return `l${sha256hex(canonicalJson([login.toLowerCase(), nonce])).slice(0, 24)}`;
}

const FINAL = new Set(["done", "failed"]);
/** Receipt states in which a message reached the session. */
const HANDED: ReadonlySet<ReceiptState> = new Set([
	"sent",
	"delivered",
	"read",
	"acked",
	"replied",
	"done",
]);

export class Launches {
	private d: LaunchDeps;
	private t: LaunchTiming;
	private runs = new Map<string, Running>();
	private starting = new Map<
		string,
		{ digest: string; promise: Promise<LaunchState> }
	>();
	private following = new Map<string, AbortController>();
	private lastReceiptPrune = 0;
	private harnessCache: { at: number; ids: Set<string> } | null = null;
	private probing: Promise<Set<string> | null> | null = null;

	constructor(deps: LaunchDeps) {
		this.d = deps;
		this.t = { ...TIMING, ...deps.timing };
	}

	stopFollowing() {
		for (const follow of this.following.values()) follow.abort();
		this.following.clear();
	}

	/** The login shell harnesses start under. */
	private shell(): string {
		if (this.d.shell) return this.d.shell;
		let sh: string | undefined;
		try {
			sh = userInfo().shell ?? undefined;
		} catch {}
		sh ||= process.env.SHELL;
		return sh && isAbsolute(sh) ? sh : "/bin/sh";
	}

	private async command(
		h: LaunchHarness,
		cwd: string,
		args?: string[],
		native?: boolean,
	) {
		if (this.d.command) return this.d.command(h, args);

		return harnessCommand(
			h,
			args,
			native,
			!args || args[0] === h ? await launchExtension(h, cwd) : undefined,
		);
	}

	/**
	 * True when `m` names this machine: empty, its id, or its name (any
	 * case, with or without the tailnet's domain).
	 */
	isHere(m: string | null | undefined): boolean {
		if (!m || m === "local") return true;
		if (m === this.d.machineId()) return true;
		const name = this.d.machine().toLowerCase();
		const want = m.toLowerCase();
		return want === name || want.split(".")[0] === name;
	}

	/** Another machine's id, by id or name (any case, with or without the domain). */
	private peerId(m: string): string | null {
		const pool = this.d.registry.pool;
		if (!pool) return null;
		const exact = pool.machineIdOf(m);
		if (exact) return exact;
		const want = m.toLowerCase().split(".")[0];
		return (
			pool.machines().find((x) => x.name.toLowerCase() === want)?.machineId ??
			null
		);
	}

	/** A launch by id: this node's, or one it follows on another machine. */
	get(id: string): LaunchState | null {
		const active = this.runs.get(id)?.state;
		if (active) return active;
		const saved = this.receipt(id)?.state;
		if (!saved || FINAL.has(saved.step)) return saved ?? null;
		if (saved.sent && saved.agentId)
			return { ...saved, step: "done", detail: null };
		const mayHaveSent = saved.prompt && saved.step === "sending" && !saved.sent;
		return {
			...saved,
			step: "failed",
			uncertain: true,
			error: mayHaveSent
				? "Pulsar restarted before confirming the first message. Check the original session before trying again."
				: "Pulsar restarted while this agent was starting. Check the original terminal before trying again.",
		};
	}

	private receipt(id: string): LaunchReceipt | null {
		const raw = this.d.store.metaGet(RECEIPT_PREFIX + id);
		return raw ? (JSON.parse(raw) as LaunchReceipt) : null;
	}

	private persist(run: Running) {
		if (run.digest)
			this.d.store.metaSet(
				RECEIPT_PREFIX + run.state.id,
				JSON.stringify({
					digest: run.digest,
					state: run.state,
				} satisfies LaunchReceipt),
			);
	}

	/**
	 * `POST /agents/launch`: here, or relayed to the machine's home node,
	 * which verifies the assertion itself (src/service/acting.ts).
	 */
	async launch(
		principal: Principal,
		machine: string | null,
		params: unknown,
		assertion?: unknown,
	): Promise<LaunchState> {
		const targetMachine =
			machine === "auto" ? this.resolveAutoMachine() : machine;
		const here = this.isHere(targetMachine);
		const result = (await this.d.acting.run(
			principal,
			"agents.launch",
			{
				machine: here
					? null
					: targetMachine
						? (this.peerId(targetMachine) ?? targetMachine)
						: null,
			},
			params,
			assertion,
		)) as LaunchState;
		const pool = this.d.registry.pool;
		const remoteId = !here && targetMachine ? this.peerId(targetMachine) : null;
		if (!remoteId || !pool) return result;
		return this.follow(remoteId, result, principal);
	}

	/** Picks the online machine (local or federated peer) with fewest busy then total agents. */
	resolveAutoMachine(): string | null {
		const localId = this.d.machineId();
		const counts = new Map<string, { busy: number; total: number }>();
		const bump = (mid: string, busy: boolean) => {
			const c = counts.get(mid) ?? { busy: 0, total: 0 };
			c.total++;
			if (busy) c.busy++;
			counts.set(mid, c);
		};
		for (const a of [
			...this.d.registry.all(),
			...this.d.registry.remoteAgents(),
		]) {
			if (a.status === "gone") continue;
			const slash = a.id.indexOf("/");
			const mid =
				a.meta.machineId ?? (slash > 0 ? a.id.slice(0, slash) : localId);
			bump(mid, a.status === "busy");
		}
		const pool = this.d.registry.pool;
		const onlinePeers =
			pool
				?.machines()
				.filter((m) => m.link === "tailnet")
				.map((m) => m.machineId) ?? [];
		const candidates = [localId, ...onlinePeers];
		candidates.sort((a, b) => {
			const ca = counts.get(a) ?? { busy: 0, total: 0 };
			const cb = counts.get(b) ?? { busy: 0, total: 0 };
			return (
				ca.busy - cb.busy ||
				ca.total - cb.total ||
				(a === localId ? -1 : b === localId ? 1 : a.localeCompare(b))
			);
		});
		const chosen = candidates[0] ?? localId;
		return chosen === localId ? null : chosen;
	}

	/** The acting handler: checks the request, starts the launch, returns at once. */
	start(user: VerifiedUser, raw: unknown): Promise<LaunchState> {
		const parsed = parseLaunchParams(raw);
		const id = launchId(user.login, parsed.nonce);
		const digest = sha256hex(canonicalJson(parsed));
		const held = this.receipt(id);
		const busy = this.starting.get(id);
		const previousDigest = held?.digest ?? busy?.digest;
		if (previousDigest && previousDigest !== digest)
			throw new RpcError(
				"conflict",
				"This request ID belongs to a different launch",
			);
		if (held) return Promise.resolve({ ...this.get(id)! });
		if (busy) return busy.promise;
		const { params: p, profileTags, setupCmd } = this.applyProfile(parsed);
		const promise = this.startOnce(
			user,
			p,
			id,
			digest,
			profileTags,
			setupCmd,
		).finally(() => this.starting.delete(id));
		this.starting.set(id, { digest, promise });
		return promise;
	}

	private applyProfile(p: LaunchParams): {
		params: LaunchParams;
		profileTags: string[];
		setupCmd: string | null;
	} {
		const profile = p.profile ? this.d.store.getProfile(p.profile) : null;
		if (p.profile && !profile)
			throw new RpcError("not_found", `No launch profile "${p.profile}"`);
		if (!profile) return { params: p, profileTags: [], setupCmd: null };
		const workspace =
			p.workspace === "worktree" || profile.worktree ? "worktree" : "current";
		const mergedPrompt =
			profile.promptPrefix && p.prompt
				? `${profile.promptPrefix.trim()}\n\n${p.prompt}`
				: (p.prompt ?? profile.promptPrefix ?? undefined);
		const canSettings = Boolean(preferredAcpBinary(p.harness));
		return {
			params: {
				...p,
				workspace,
				...(p.copyEnv === undefined ? { copyEnv: profile.copyEnv } : {}),
				...(canSettings && !p.model && profile.model
					? { model: profile.model }
					: {}),
				...(canSettings && !p.effort && profile.effort
					? { effort: profile.effort }
					: {}),
				...(mergedPrompt ? { prompt: mergedPrompt } : {}),
			},
			profileTags: profile.tags,
			setupCmd: profile.setupCmd,
		};
	}

	private async prepareResume(
		harness: LaunchHarness,
		id: string,
		cwd: string,
	): Promise<Resume> {
		const key = this.d.registry.agentId(harness, id, null);
		const active = this.d.registry
			.all()
			.some((a) => a.status !== "gone" && archiveAddress(a) === key);
		if (active) throw new RpcError("conflict", "This session is already open");
		const known = this.d.savedSession?.(key);
		let original = known?.cwd;
		let resume: Resume;
		if (known?.meta.acp === "1") {
			if (
				known.sessionId !== id ||
				known.harness !== harness ||
				known.meta.acpResume !== "1" ||
				!ACP_BINARIES.has(harness)
			)
				throw new RpcError(
					"bad_request",
					"This provider did not advertise ACP resume or load",
				);
			resume = { args: ["pulsar", "acp", harness, "--resume", id], acp: true };
		} else {
			const driver = driverFor(harness);
			if (!driver?.nativeResume?.valid(id))
				throw new RpcError(
					"bad_request",
					"This session cannot resume with its native CLI",
				);
			const saved = await driver.readSession?.(id);
			if (!saved)
				throw new RpcError(
					"not_found",
					"The native session is no longer available",
				);
			const args = driver.nativeResume.args(id, saved);
			if (!args)
				throw new RpcError(
					"bad_request",
					"No exact native session file is available",
				);
			original = saved.cwd ?? original;
			let loaded: "busy" | "idle" | null | undefined;
			try {
				loaded = original
					? await driver.nativeResume.loaded?.(id, original)
					: undefined;
			} catch {
				throw new RpcError(
					"unavailable",
					"Could not check whether the native session is already open",
				);
			}
			if (loaded)
				throw new RpcError("conflict", "This session is already open");
			const scanned = (await driver.scan?.sessions()) ?? [];
			const rows = Array.isArray(scanned) ? scanned : scanned.sessions;
			if (!driver.scan && saved.sessionFile) {
				const open = await exec(
					"lsof",
					["-nP", "-t", "--", saved.sessionFile],
					{ timeoutMs: 4000, lane: "user" },
				);
				if (open.stdout.trim())
					throw new RpcError(
						"conflict",
						"The native session file is still open",
					);
				if (open.code !== 1 || open.timedOut)
					throw new RpcError(
						"unavailable",
						"Could not check whether the native session file is open",
					);
			}
			if (rows.some((row) => row.sessionId === id))
				throw new RpcError("conflict", "This session is already open");
			if (!Array.isArray(scanned))
				throw new RpcError(
					"unavailable",
					"Could not check whether the native session is already open",
				);
			if (
				rows.some(
					(row) =>
						(row.sessionId.startsWith("pid:") &&
							!(
								harness === "antigravity" &&
								row.meta.foreignAntigravityStore === "1"
							)) ||
						(row.meta.sessionFrom === "folder" && row.cwd === original),
				)
			)
				throw new RpcError(
					"conflict",
					"The harness has an open session whose identity is still unknown",
				);
			resume = { args, acp: false, sessionFile: saved.sessionFile };
		}
		if (!original || (await this.folder(original)) !== cwd)
			throw new RpcError(
				"bad_request",
				"Resume this session in its original folder",
			);
		return resume;
	}

	private async startOnce(
		user: VerifiedUser,
		p: LaunchParams,
		id: string,
		digest: string,
		profileTags: string[] = [],
		setupCmd: string | null = null,
	): Promise<LaunchState> {
		this.prune();

		const cwd = await this.folder(p.cwd);
		if (p.native && !(await this.verifyNative(p.harness, cwd)))
			throw new RpcError(
				"bad_request",
				"The native harness is unavailable in this folder",
			);
		const resume = p.resumeSessionId
			? await this.prepareResume(p.harness, p.resumeSessionId, cwd)
			: undefined;
		let dir = cwd;
		let worktree: {
			root: string;
			path: string;
			branch: string;
			base: string;
		} | null = null;
		if (p.workspace === "worktree") {
			const root = await worktreeRoot(cwd);
			if (!root)
				throw new RpcError("bad_request", `${cwd} is not in a git repo`);
			const branch = p.branch ?? `pulsar/${p.harness}-${id}`;
			const fmt = await runGit(root, ["check-ref-format", "--branch", branch], {
				mode: "read",
			});
			if (!fmt.ok)
				throw new RpcError("bad_request", `not a valid branch name: ${branch}`);
			const exists = await runGit(
				root,
				["show-ref", "--verify", "--quiet", `refs/heads/${branch}`],
				{ mode: "read" },
			);
			if (exists.ok)
				throw new RpcError("bad_request", `branch ${branch} already exists`);
			const base = p.base ?? "HEAD";
			const ok = await runGit(
				root,
				[
					"rev-parse",
					"--verify",
					"--quiet",
					"--end-of-options",
					`${base}^{commit}`,
				],
				{ mode: "read" },
			);
			if (!ok.ok)
				throw new RpcError("bad_request", `no branch or commit ${base}`);
			const path = join(dirname(root), `${basename(root)}-${slug(branch)}`);
			if (await exists_(path))
				throw new RpcError("bad_request", `${path} already exists`);
			worktree = { root, path, branch, base };
			dir = join(path, relative(root, cwd));
		}

		const now = Date.now();
		const state: LaunchState = {
			id,
			machineId: this.d.machineId(),
			machine: this.d.machine(),
			harness: p.harness,
			cwd: dir,
			branch: worktree?.branch ?? null,
			step: worktree ? "worktree" : "starting",
			detail: null,
			error: null,
			agentId: null,
			session: p.resumeSessionId
				? `pulsar-resume-${createHash("sha256")
						.update(JSON.stringify([p.harness, p.resumeSessionId]))
						.digest("hex")
						.slice(0, 32)}`
				: `pulsar-${id}`,
			prompt: !!p.prompt,
			sent: false,
			startedAt: now,
			updatedAt: now,
		};
		const run: Running = { state, params: p, digest, resume };
		const authDir =
			!p.native && !resume && preferredAcpBinary(p.harness)
				? await mkdtemp(join(tmpdir(), "pulsar-launch-auth-")).catch(() => null)
				: null;
		const authMarker = authDir ? join(authDir, "required") : null;
		this.persist(run);
		this.runs.set(id, run);
		this.emit(run);
		void this.drive(run, user, worktree, authMarker, profileTags, setupCmd)
			.catch((e: unknown) =>
				this.fail(run, user, (e as Error).message || "launch failed"),
			)
			.finally(
				() =>
					authDir &&
					rm(authDir, { recursive: true, force: true }).catch(() => {}),
			);
		return { ...state };
	}

	/** `~` and `~/x` on this machine; must be an existing folder. */
	private async folder(raw: string): Promise<string> {
		const cwd =
			raw === "~"
				? homedir()
				: raw.startsWith("~/")
					? join(homedir(), raw.slice(2))
					: raw;
		let s: Awaited<ReturnType<typeof stat>>;
		try {
			s = await stat(cwd);
		} catch {
			throw new RpcError(
				"not_found",
				`no folder ${cwd} on ${this.d.machine()}`,
			);
		}
		if (!s.isDirectory())
			throw new RpcError("bad_request", `${cwd} is not a folder`);
		// Real path: git's worktree root is one, and agents report theirs.
		return realpath(cwd).catch(() => cwd);
	}

	private async drive(
		run: Running,
		user: VerifiedUser,
		worktree: {
			root: string;
			path: string;
			branch: string;
			base: string;
		} | null,
		authMarker: string | null,
		profileTags: string[] = [],
		profileSetupCmd: string | null = null,
	) {
		const s = run.state;
		const label = LAUNCH_HARNESSES[s.harness].label;
		if (worktree) {
			this.set(run, { step: "worktree", detail: worktree.path });
			const r = await runGit(worktree.root, [
				"worktree",
				"add",
				"-b",
				worktree.branch,
				"--",
				worktree.path,
				worktree.base,
			]);
			if (!r.ok)
				return this.fail(
					run,
					user,
					`Couldn't create the worktree: ${r.message}`,
				);
			const prefs = this.d.store.getProjectPrefs(worktree.root);
			const shouldCopyEnv = run.params.copyEnv ?? prefs?.copyEnv ?? true;
			if (shouldCopyEnv) {
				await copyDetectedEnvFiles(worktree.root, worktree.path).catch(
					() => [],
				);
			}
			if (run.params.checkpointRef && this.d.onWorktreeCreated) {
				this.set(run, {
					step: "worktree",
					detail: "Applying checkpoint snapshot",
				});
				await this.d.onWorktreeCreated(worktree.path, run.params.checkpointRef);
			}
			const effectiveSetup = profileSetupCmd ?? prefs?.setupCmd ?? null;
			if (effectiveSetup?.trim()) {
				this.set(run, { step: "worktree", detail: "Running setup command" });
				const setup = await runConfiguredSetupCommand(
					worktree.path,
					effectiveSetup.trim(),
				);
				if (!setup.ok) {
					return this.fail(
						run,
						user,
						`Worktree setup command failed: ${(setup.stderr || setup.stdout || `exit ${setup.exitCode}`).slice(0, 240)}`,
					);
				}
			}
		}
		const { model, effort } = run.params;
		const configured = !!(model || effort);
		const args = configured
			? [
					"pulsar",
					"acp",
					s.harness,
					...(model ? ["--model", model] : []),
					...(effort ? ["--effort", effort] : []),
				]
			: run.resume?.args;
		this.set(run, {
			step: "starting",
			detail: configured
				? "Confirming first-turn settings with the provider"
				: null,
		});
		const started = await newSession(
			s.session!,
			s.cwd,
			[
				...(authMarker
					? ["/usr/bin/env", `${ACP_LAUNCH_AUTH_ENV}=${authMarker}`]
					: []),
				this.shell(),
				"-lic",
				await this.command(s.harness, s.cwd, args, run.params.native),
			],
			this.d.tmux,
		);
		if (!started.ok)
			return this.fail(run, user, `Couldn't start tmux: ${started.error}`);
		const pane = started.pane;
		const shellPid = await panePid(pane, this.d.tmux);
		this.set(run, { step: "waiting" });

		const t0 = Date.now();
		/** The ready clock: from the start, or from when a dialog was answered. */
		let readyFrom = t0;
		let last = "";
		let quiet = 0;
		let named = false;
		let shared = false;
		let lineageRecorded = false;
		let terminalSince: number | null = null;
		const launchTags = [
			...new Set([...profileTags, ...(run.params.tags ?? [])]),
		];
		for (;;) {
			if (this.d.registry.closed) return;
			await new Promise((r) => {
				const t = setTimeout(r, this.t.pollMs);
				t.unref?.();
			});
			if (this.d.registry.closed) return;
			const text = await capture(pane, { ...this.d.tmux, lines: 0 });
			const paneGone = text === null || !(await panePid(pane, this.d.tmux));
			if (authMarker && (await exists_(authMarker))) {
				const native = await this.verifyNative(s.harness, s.cwd);
				return this.fail(
					run,
					user,
					`${label} needs sign-in for managed ACP on ${s.machine}.${s.prompt ? " Your first message is still in the draft." : ""}`,
					native ? { nativeFallback: true } : undefined,
				);
			}
			if (paneGone) {
				const tail = last.trim().split("\n").slice(-3).join(" ").trim();
				return this.fail(
					run,
					user,
					`${label} exited${configured ? " before confirming first-turn settings" : ""}${tail ? `: ${tail.slice(0, 300)}` : ""}${configured && s.prompt ? "; your message was not sent" : ""}`,
				);
			}
			quiet = text === last ? quiet + 1 : 0;
			last = text;
			const agent = await this.match(
				s,
				shellPid,
				t0,
				run.params.resumeSessionId,
				configured ? true : run.params.native ? false : run.resume?.acp,
				run.resume,
				run.params.shared,
			);
			if (agent) {
				if (run.params.shared && !shared) {
					if (!this.d.shareAgent)
						return this.fail(run, user, "Session sharing is unavailable");
					this.d.shareAgent(agent, user);
					shared = true;
				}
				// The launcher knows the pane: Stop and typing reach it.
				if (
					!(s.harness === "codex" && run.resume?.acp === false) &&
					agent.meta.sessionFrom !== "tab" &&
					agent.meta.tmux !== pane
				)
					agent.meta.tmux = pane;
				if (agent.id !== s.agentId) this.d.onAgent?.(agent.id);
				if (!named && (run.params.name || launchTags.length > 0)) {
					this.d.registry.setIdentity(agent, {
						...(run.params.name ? { name: run.params.name } : {}),
						...(launchTags.length > 0 ? { tagsAdd: launchTags } : {}),
					});
					named = true;
				}
				if (!lineageRecorded && run.params.parentAgentId) {
					this.d.store.setLineage(
						agent.id,
						run.params.parentAgentId,
						run.params.lineageKind ?? "spawn",
					);
					lineageRecorded = true;
				}
			}
			const needs = agent ? this.d.registry.needsYou(agent.id) : null;
			const dialog =
				terminalDialog(text) ??
				(needs?.reason === "terminal"
					? (needs.detail?.replace(/^Waiting in the terminal:\s*/i, "") ??
						"a dialog")
					: null);
			const agentId = agent?.id ?? null;
			if (dialog) {
				terminalSince ??= Date.now();
				this.set(run, {
					step: "terminal",
					detail: `Waiting in the terminal: ${dialog}`,
					agentId,
				});
				if (Date.now() - terminalSince > this.t.terminalMs)
					return this.fail(
						run,
						user,
						`Nobody answered the ${dialog} dialog on ${s.machine}${s.prompt ? "; your message was not sent" : ""}`,
					);
				continue;
			}
			if (terminalSince !== null) {
				// Answered: the ready clock starts again.
				terminalSince = null;
				readyFrom = Date.now();
				quiet = 0;
			}
			const confirmed =
				!!agent &&
				(!model || agent.model === model) &&
				(!effort || agent.meta.acpEffort === effort);
			this.set(run, {
				step: "waiting",
				detail:
					configured && !confirmed
						? "Waiting for the provider to confirm first-turn settings"
						: null,
				agentId,
			});
			// Ready: a message would reach the session now (its Pulsar
			// connection or a push path, not only an inbox), and it is idle.
			const ready =
				confirmed &&
				(!run.params.prompt ||
					(agent.reach === "push" &&
						(agent.status === "idle" ||
							(agent.status === "unknown" && quiet >= this.t.quietPolls))));
			if (ready) break;
			if (Date.now() - readyFrom > this.t.readyMs)
				return this.fail(
					run,
					user,
					configured && !confirmed
						? `The provider did not confirm first-turn settings${s.prompt ? "; your message was not sent" : ""}.`
						: agent && agent.reach !== "push"
							? `${label} started, but Pulsar can't reach its session to send your message. Run \`pulsar doctor\` on ${s.machine}.`
							: agent
								? `${label} didn't become ready${s.prompt ? "; your message was not sent" : ""}`
								: `${label} started but didn't connect to Pulsar. Run \`pulsar doctor\` on ${s.machine}.`,
				);
		}

		const agentId = s.agentId!;
		if (run.params.prompt) {
			this.set(run, { step: "sending" });
			let state: ReceiptState | null;
			try {
				state = await this.d.send(user, agentId, run.params.prompt, configured);
			} catch (e) {
				return this.fail(
					run,
					user,
					`Couldn't confirm your first message: ${(e as Error).message}`,
					{ uncertain: true },
				);
			}
			// Only a message handed to the session counts as sent.
			if (!state || !HANDED.has(state))
				return this.fail(
					run,
					user,
					`Couldn't confirm your first message (${state ?? "no receipt"})`,
					state === null || state === "queued" || state === "held"
						? { uncertain: true }
						: undefined,
				);
			this.set(run, { sent: true });
		}
		this.set(run, { step: "done", detail: null });
		this.audit(user, run, true, null);
	}

	/**
	 * The new agent: its process is the pane's (the login shell exec'd into
	 * the harness) or under it; else, with no pid, one that registered in
	 * that folder since the launch started.
	 */
	private async match(
		s: LaunchState,
		shellPid: number | null,
		since: number,
		resumeSessionId?: string,
		managed?: boolean,
		resume?: Resume,
		requireProcessMatch = false,
	): Promise<Agent | null> {
		const candidates = this.d.registry
			.all()
			.filter(
				(a) =>
					a.harness === s.harness &&
					a.status !== "gone" &&
					(managed === undefined || (a.meta.acp === "1") === managed) &&
					(!requireProcessMatch ||
						(!!archiveAddress(a) && !isFolderGuess(a))) &&
					(!resumeSessionId ||
						(archiveAddress(a) ===
							this.d.registry.agentId(s.harness, resumeSessionId, null) &&
							(a.meta.acp === "1") === managed)),
			);
		const shared =
			resume && !resume.acp
				? driverFor(s.harness)?.nativeResume?.loaded
				: undefined;
		if (!candidates.length && !shared) return null;
		if (shellPid) {
			const direct = candidates.find((a) => a.pid === shellPid);
			if (direct) return direct;
			const procs = await processSnapshot(1000, "user");
			const under = (pid: number) => {
				for (let p = pid, n = 0; p > 1 && n < 32; n++) {
					if (p === shellPid) return true;
					const next = procs.get(p)?.ppid;
					if (!next || next === p) return false;
					p = next;
				}
				return false;
			};
			const child = candidates.find(
				(a) =>
					(a.pid !== null && under(a.pid)) ||
					(!!resumeSessionId &&
						a.harness === "opencode" &&
						a.meta.sessionFrom === "tab" &&
						under(Number(a.meta.tuiPid))),
			);
			if (child) return child;
			if (
				resume &&
				resumeSessionId &&
				shared &&
				Date.now() - (resume.lastProbe ?? 0) >= 1000
			) {
				resume.lastProbe = Date.now();
				const terminal = [...procs.values()].find((proc) => {
					if (!under(proc.pid)) return false;
					const [exe, ...argv] = proc.args.trim().split(/\s+/);
					return (
						!!exe &&
						basename(exe) === resume.args[0] &&
						argv.length + 1 === resume.args.length &&
						argv.every((arg, i) => arg === resume.args[i + 1])
					);
				});
				if (!terminal) return null;
				let status: "idle" | "busy" | "unknown" | null = await shared(
					resumeSessionId,
					s.cwd,
				).catch(() => null);
				if (!status && resume.sessionFile) {
					const owners = await exec(
						"lsof",
						["-nP", "-t", "--", resume.sessionFile],
						{ lane: "user", timeoutMs: 2500 },
					);
					if (
						owners.ok &&
						owners.stdout
							.trim()
							.split(/\s+/)
							.some((pid) => under(Number(pid)))
					)
						status = "unknown";
				}
				if (status) {
					// Keep the shared server's original registration when it exists. The
					// TUI proves this launch, not terminal control over every server thread.
					const known = this.d.registry.get(
						this.d.registry.agentId(s.harness, resumeSessionId, null),
					);
					if (known && known.status !== "gone")
						return known.meta.acp === "1" ? null : known;
					return this.d.registry.upsert({
						harness: s.harness,
						sessionId: resumeSessionId,
						pid: terminal.pid,
						cwd: s.cwd,
						project: basename(s.cwd),
						branch: s.branch,
						tags: [],
						meta: { sessionFrom: "native-resume" },
						registered: false,
						status,
					});
				}
			}
		}
		if (requireProcessMatch || resumeSessionId || managed === true) return null;
		const recent = candidates.filter(
			(a) => a.pid === null && a.cwd === s.cwd && a.createdAt >= since,
		);
		return recent.length === 1 ? recent[0]! : null;
	}

	private set(run: Running, patch: Partial<LaunchState>) {
		const s = run.state;
		if (FINAL.has(s.step)) return;
		let changed = false;
		for (const [k, v] of Object.entries(patch) as [keyof LaunchState, never][])
			if (s[k] !== v) {
				(s as unknown as Record<string, unknown>)[k] = v;
				changed = true;
			}
		if (!changed) return;
		s.updatedAt = Math.max(Date.now(), s.updatedAt + 1);
		this.persist(run);
		this.emit(run);
	}

	private fail(
		run: Running,
		user: Principal,
		error: string,
		flags?: Pick<LaunchState, "uncertain" | "nativeFallback">,
	) {
		if (FINAL.has(run.state.step)) return;
		this.set(run, {
			step: "failed",
			error: error.slice(0, 500),
			...flags,
		});
		this.audit(user, run, false, error);
	}

	private emit(run: Running) {
		this.d.events.emit("launch", { ...run.state });
	}

	/** The outcome, next to the acting op's own audit row (which ends when it returns). */
	private audit(
		user: Principal,
		run: Running,
		ok: boolean,
		error: string | null,
	) {
		const s = run.state;
		this.d.store.audit({
			at: Date.now(),
			principal: principalLabel(user),
			op: "agents.launch.result",
			target: s.agentId ?? `launch:${s.id}`,
			detail: JSON.stringify({
				harness: s.harness,
				cwd: s.cwd,
				session: s.session,
				...(error ? { error } : {}),
			}),
			ok,
		});
	}

	/** Drop expired local results and remote launches that no longer have a follower. */
	private prune(now = Date.now()) {
		for (const [id, r] of this.runs)
			if (
				now - r.state.updatedAt > this.t.keepMs &&
				(FINAL.has(r.state.step) || (!r.digest && !this.following.has(id)))
			)
				this.runs.delete(id);
		if (now - this.lastReceiptPrune < this.t.keepMs) return;
		this.lastReceiptPrune = now;
		for (const { key, value } of this.d.store.metaByPrefix(RECEIPT_PREFIX)) {
			const r = JSON.parse(value) as LaunchReceipt;
			if (now - r.state.updatedAt > RECEIPT_KEEP_MS)
				this.d.store.metaDelete(key);
		}
	}

	// ------------------------------------------------------- another machine

	/**
	 * Follows a launch on another machine: reads its state there until it
	 * ends, and repeats it here as `launch` events with pool addresses.
	 */
	private follow(
		machineId: string,
		first: LaunchState,
		as: Principal,
	): LaunchState {
		this.prune();
		const id = `${machineId}/${first.id}`;
		const held = this.runs.get(id);
		const local = (r: LaunchState): LaunchState => ({
			...r,
			id,
			machineId,
			agentId: r.agentId ? `${machineId}/${r.agentId}` : null,
		});
		const run: Running = held ?? {
			state: local(first),
			params: {
				nonce: "remote",
				cwd: first.cwd,
				harness: first.harness,
				workspace: "current",
			},
		};
		const initial = local(first);
		if (held && initial.updatedAt < held.state.updatedAt) return held.state;
		run.state = initial;
		this.runs.set(id, run);
		this.emit(run);
		if (FINAL.has(run.state.step) || this.following.has(id))
			return { ...run.state };
		const controller = new AbortController();
		this.following.set(id, controller);
		const pool = this.d.registry.pool!;
		void (async () => {
			let misses = 0;
			let doneSeen: number | null = null;
			const until = Date.now() + this.t.readyMs + this.t.terminalMs + 60_000;
			while (
				!controller.signal.aborted &&
				!FINAL.has(run.state.step) &&
				Date.now() < until
			) {
				// Every read leaves an audit row there: slower while a dialog waits.
				const wait =
					this.t.followMs *
					Math.max(
						run.state.step === "terminal" ? 3 : 1,
						2 ** Math.min(4, misses),
					);
				await delay(wait, undefined, {
					signal: controller.signal,
					ref: false,
				}).catch(() => {});
				if (controller.signal.aborted) return;
				try {
					const next = (await pool.launchRead?.(
						machineId,
						{ op: "launch.status", id: first.id },
						as,
					)) as LaunchState | undefined;
					if (controller.signal.aborted) return;
					if (!next) break;
					misses = 0;
					const l = local(next);
					if (l.agentId && l.agentId !== run.state.agentId)
						this.d.onAgent?.(l.agentId);
					// Done there: shown done here once this node's pool lists the
					// agent (the app opens its session next), or after a while.
					if (
						l.step === "done" &&
						l.agentId &&
						!this.d.registry.find(l.agentId)
					) {
						doneSeen ??= Date.now();
						if (Date.now() - doneSeen < 15_000) continue;
					}
					const changed =
						l.updatedAt !== run.state.updatedAt ||
						l.step !== run.state.step ||
						run.state.reconnecting;
					run.state = l;
					if (changed) this.emit(run);
				} catch {
					if (++misses === 3) {
						run.state = { ...run.state, reconnecting: true };
						this.emit(run);
					}
				}
			}
			if (!controller.signal.aborted && !FINAL.has(run.state.step)) {
				run.state = { ...run.state, reconnecting: true };
				this.emit(run);
			}
		})().finally(() => {
			if (this.following.get(id) === controller) this.following.delete(id);
		});
		return { ...run.state };
	}

	// ----------------------------------------------------------------- reads

	/** `GET /machines/:m/projects` and `/refs`, here or on the machine's home node. */
	async read(
		principal: Principal,
		machine: string | null,
		req: LaunchRead,
	): Promise<unknown> {
		if (principal.kind !== "human")
			throw new RpcError("forbidden", "only the human operator starts agents");
		const m = machine ?? "";
		if (this.isHere(m)) return this.readHere(principal, req);
		const pool = this.d.registry.pool;
		const id = this.peerId(m);
		if (!pool || !id) throw new RpcError("not_found", `no machine ${m}`);
		if (!pool.launchRead)
			throw new RpcError("unreachable", "no other machines are linked");
		const r = await pool.launchRead(id, req, principal);
		if (req.op === "launch.status" || req.op === "launch.receipt") {
			if (r === null) return null;
			return this.follow(id, r as LaunchState, principal);
		}
		return r;
	}

	/** The home node's answer to a read (federation receiver, and here). */
	async readHere(principal: Principal, req: LaunchRead): Promise<unknown> {
		if (principal.kind !== "human")
			throw new RpcError("forbidden", "only the human operator starts agents");
		switch (req.op) {
			case "launch.status": {
				const s = this.get(String(req.id));
				if (!s || s.id.includes("/"))
					throw new RpcError("not_found", `no launch ${req.id}`);
				return s;
			}
			case "launch.receipt":
				if (!NONCE.test(req.nonce))
					throw new RpcError("bad_request", "launch: bad nonce");
				return this.get(launchId(principal.login, req.nonce));
			case "launch.options":
				return this.options();
			case "launch.refs":
				return this.refs(String(req.cwd).slice(0, MAX_PATH));
			default:
				throw new RpcError("bad_request", "unknown launch read");
		}
	}

	/** Folders agents ran in here, and which harnesses are installed. */
	async options(cwd?: string): Promise<LaunchOptions> {
		const by = new Map<string, LaunchProject>();
		const note = (path: string, live: boolean, at: number) => {
			const p = by.get(path) ?? {
				path,
				name: basename(path) || path,
				agents: 0,
				lastSeen: 0,
			};
			if (live) p.agents++;
			p.lastSeen = Math.max(p.lastSeen, at);
			by.set(path, p);
		};
		for (const a of this.d.registry.all())
			if (a.cwd && isAbsolute(a.cwd) && !a.id.includes("/"))
				note(a.cwd, a.status !== "gone", a.lastSeen);
		for (const r of this.runs.values())
			if (!r.state.id.includes("/"))
				note(r.state.cwd, false, r.state.startedAt);
		const projects = [...by.values()]
			.sort((a, b) => b.lastSeen - a.lastSeen)
			.slice(0, 200);
		const installed = await this.installed();
		return {
			machineId: this.d.machineId(),
			machine: this.d.machine(),
			home: homedir(),
			projects,
			checked: installed !== null,
			...(cwd
				? {
						envFiles: await detectEnvFiles(
							await this.folder(cwd).catch(() => cwd),
						),
					}
				: {}),
			harnesses: await Promise.all(
				HARNESS_IDS.map(async (id) => {
					const entry = LAUNCH_HARNESSES[id];
					const binary = preferredAcpBinary(id);
					const acp =
						binary !== undefined &&
						installed?.has("pulsar") &&
						installed.has(binary);
					const native = !("managed" in entry) && installed?.has(entry.bin);
					const mode = acp ? "acp" : native ? "native" : undefined;
					return {
						id,
						label: entry.label,
						installed: mode !== undefined,
						...(mode ? { mode } : {}),
						...(acp ? { settings: await this.settingHints(id) } : {}),
					};
				}),
			),
		};
	}

	private async settingHints(
		harness: LaunchHarness,
	): Promise<NonNullable<LaunchOptions["harnesses"][number]["settings"]>> {
		if (!this.d.commands) return {};
		const sample = this.d.registry
			.live()
			.find(
				(agent) =>
					agent.harness === harness &&
					agent.meta.acp === "1" &&
					agent.reach === "push",
			);
		if (!sample) return {};
		let timer: ReturnType<typeof setTimeout> | undefined;
		const wait = new Promise<null>((done) => {
			timer = setTimeout(() => done(null), 500);
		});
		const catalog = await Promise.race([
			this.d.commands(sample.id).catch(() => null),
			wait,
		]).finally(() => clearTimeout(timer));
		const hints: Partial<
			Record<keyof LaunchSettings, { value: string; label: string }[]>
		> = {};
		for (const kind of ["model", "effort"] as const) {
			const choices = catalog?.commands.find(
				({ name }) => name === kind,
			)?.argumentChoices;
			if (choices?.length) hints[kind] = choices;
		}
		return hints;
	}

	/**
	 * Harnesses a login shell finds (the daemon's own PATH is not the
	 * operator's). Cached for a few minutes.
	 */
	/**
	 * What a login shell finds, or null while it is still looking. A read
	 * waits up to `probeWaitMs`; the shell itself may take `probeMs` (a
	 * cold rc file), and its answer is kept once it finishes.
	 */
	private async installed(): Promise<Set<string> | null> {
		const c = this.harnessCache;
		if (c && Date.now() - c.at < 5 * 60_000) return c.ids;
		// One login shell at a time: concurrent reads share its answer.
		this.probing ??= this.probe().finally(() => {
			this.probing = null;
		});
		let timer: ReturnType<typeof setTimeout> | undefined;
		const wait = new Promise<null>((resolve) => {
			timer = setTimeout(() => resolve(null), this.t.probeWaitMs);
		});
		try {
			return await Promise.race([this.probing, wait]);
		} finally {
			clearTimeout(timer);
		}
	}

	private async probe(): Promise<Set<string> | null> {
		const ids = await this.probeAt(homedir());
		if (ids) this.harnessCache = { at: Date.now(), ids };
		return ids;
	}

	private async verifyNative(harness: LaunchHarness, cwd: string) {
		const entry = LAUNCH_HARNESSES[harness];
		return (
			!("managed" in entry) &&
			!!(await this.probeAt(cwd, this.t.probeWaitMs))?.has(entry.bin)
		);
	}

	private async probeAt(
		cwd: string,
		timeoutMs = this.t.probeMs,
	): Promise<Set<string> | null> {
		const r = await exec(this.shell(), ["-lic", PROBE_SCRIPT], {
			lane: "user",
			timeoutMs,
			cwd,
		});
		// Only a probe that finished is kept: a timed-out or failed one is
		// asked again next time.
		if (!r.ok || r.timedOut) return null;
		return parseProbe(r.stdout);
	}

	/** Branches of the repo that holds `cwd` (newest first). */
	async refs(raw: string): Promise<LaunchRefs> {
		let cwd: string;
		try {
			cwd = await this.folder(raw.trim());
		} catch {
			return { root: null, current: null, branches: [] };
		}
		const root = await worktreeRoot(cwd);
		if (!root) return { root: null, current: null, branches: [] };
		const [head, list] = await Promise.all([
			runGit(root, ["symbolic-ref", "--quiet", "--short", "HEAD"], {
				mode: "read",
			}),
			runGit(
				root,
				[
					"for-each-ref",
					"--sort=-committerdate",
					"--count=500",
					"--format=%(refname)",
					"refs/heads",
					"refs/remotes",
				],
				{ mode: "read" },
			),
		]);
		const branches: LaunchRefs["branches"] = [];
		if (list.ok)
			for (const line of list.stdout.split("\n")) {
				const ref = line.trim();
				if (ref.startsWith("refs/heads/"))
					branches.push({ name: ref.slice(11), remote: false });
				else if (ref.startsWith("refs/remotes/") && !ref.endsWith("/HEAD"))
					branches.push({ name: ref.slice(13), remote: true });
			}
		return {
			root,
			current: head.ok ? head.stdout.trim() || null : null,
			branches,
		};
	}
}

async function exists_(path: string): Promise<boolean> {
	try {
		await stat(path);
		return true;
	} catch {
		return false;
	}
}
