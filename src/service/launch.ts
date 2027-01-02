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
import { z } from "zod";
import { canonicalJson, sha256hex } from "../canonical.ts";
import { bundledCliEntry } from "../client.ts";
import { canConvert } from "../convert/harnesses.ts";
import {
	type Conversion,
	type ConvertOptions,
	convertInWorker,
} from "../convert/worker.ts";
import { exec } from "../exec.ts";
import { runGit, worktreeRoot } from "../git-write.ts";
import { ACP_PROVIDERS } from "../harness-catalog/acp-catalog.ts";
import { launchable } from "../harness-catalog/catalog.ts";
import { validAcpModeId } from "../harnesses/acp-controls.ts";
import { ACP_LAUNCH_AUTH_ENV } from "../harnesses/acp-identity.ts";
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
import { execLsof, processSnapshot } from "../processes.ts";
import { fail } from "../rpc.ts";
import { getPath } from "../setup-kit/files.ts";
import type { Store } from "../store.ts";
import { capture, newSession, panePid, type TmuxOptions } from "../tmux.ts";
import type { Agent, ReceiptState } from "../types.ts";
import { isFolderGuess } from "../types.ts";
import type { Acting, VerifiedUser } from "./acting.ts";
import { type Principal, principalLabel } from "./caller.ts";
import type { EventBus } from "./events.ts";
import {
	endAfterRestart,
	type FollowEvent,
	followTransition,
	isFinalStep,
} from "./launch-state.ts";
import { LIMITS } from "./limits.ts";
import type { Registry } from "./registry.ts";
import { checkLaunchPolicy } from "./sensitive-policy.ts";
import { archiveAddress } from "./session-history.ts";
import { defined } from "./util.ts";
import {
	copyDetectedEnvFiles,
	detectEnvFiles,
	runConfiguredSetupCommand,
} from "./workspace-detect.ts";

export const LAUNCH_HARNESSES = Object.fromEntries(
	launchable.map((h) => [h.id, h]),
) as Record<LaunchHarness, (typeof launchable)[number]>;
const HARNESS_IDS = launchable.map((h) => h.id);
const ACP_BINARIES = new Map<LaunchHarness, string>(
	ACP_PROVIDERS.map(({ id, binary }) => [id, binary]),
);

function preferredAcpBinary(id: LaunchHarness) {
	return id === "omp" ? undefined : ACP_BINARIES.get(id);
}

const shellQuote = (arg: string) => `'${arg.replaceAll("'", "'\\''")}'`;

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
	if (resumeArgs) return nativeCommand(resumeArgs);
	const acp = `exec pulsar acp ${entry.id}`;
	if ("managed" in entry) return acp;
	const native = nativeExt ? nativeCommand([entry.bin]) : `exec ${entry.bin}`;
	if (forceNative) return native;
	const binary = preferredAcpBinary(h);
	return binary
		? `exec /bin/sh -c ${shellQuote(`case "$(command -v pulsar 2>/dev/null):$(command -v ${binary} 2>/dev/null)" in /*:/*) ${acp} ;; *) ${native} ;; esac`)}`
		: native;
}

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
	} catch {}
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
			const source = entry.startsWith("!") ? entry.slice(1) : entry;
			if (
				(await realpath(piLocalPath(dir, source)).catch(() => null)) === bundle
			)
				return true;
		}
	}
	return false;
}

const DIALOGS: { re: RegExp; what: string }[] = [
	{
		re: /trust (the files in |the contents of )?this (folder|directory|repository)/i,
		what: "folder trust",
	},
	{ re: /Do you trust/i, what: "folder trust" },
	{ re: /a project you created or one you trust/i, what: "folder trust" },
	{ re: /Yes, I trust this folder/i, what: "folder trust" },
];

export function terminalDialog(text: string): string | null {
	const tail = text.trimEnd().split("\n").slice(-25).join("\n");
	return DIALOGS.find((d) => d.re.test(tail))?.what ?? null;
}

const homedir = () => process.env.HOME || osHome();

const PROBE_BINARIES = new Set([
	"pulsar",
	...HARNESS_IDS.map((h) => LAUNCH_HARNESSES[h].bin),
	...ACP_BINARIES.values(),
]);
const PROBE_SCRIPT = `exec /bin/sh -c 'for c in ${[...PROBE_BINARIES].join(" ")}; do p=$(command -v "$c" 2>/dev/null) && printf "\\nPULSAR_BIN:%s:%s\\n" "$c" "$p"; done; exit 0'`;

const ESCAPES =
	// biome-ignore lint/suspicious/noControlCharactersInRegex: escape codes are control characters
	/\x1b\][^\x07\x1b]*(?:\x07|\x1b\\)|\x1b\[[0-?]*[ -/]*[@-~]|\x1b[@-_]/g;

export function parseProbe(stdout: string): Set<string> {
	const ids = new Set<string>();
	const text = stdout.replace(ESCAPES, "");
	for (const m of text.matchAll(/PULSAR_BIN:([a-z][a-z0-9-]*):(\/[^\r\n]*)/g)) {
		const bin = m[1]!;
		if (PROBE_BINARIES.has(bin) && isAbsolute(m[2]!.trim())) ids.add(bin);
	}
	return ids;
}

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

const optStr = (key: string, max: number) =>
	z
		.string({ error: `launch: bad ${key}` })
		.max(max, `launch: bad ${key}`)
		.optional();

const LaunchSchema = z.strictObject({
	nonce: z
		.string({ error: "launch: bad nonce" })
		.max(64, "launch: bad nonce")
		.regex(NONCE, "launch: bad nonce"),
	cwd: z
		.string({ error: "launch: bad cwd" })
		.max(MAX_PATH, "launch: bad cwd")
		.transform((s) => s.trim())
		.refine(
			(s) => !!s && (isAbsolute(s) || s === "~" || s.startsWith("~/")),
			"launch: the folder must be an absolute path",
		),
	harness: z.enum(HARNESS_IDS as [LaunchHarness, ...LaunchHarness[]], {
		error: "launch: unknown harness",
	}),
	workspace: z.enum(["current", "worktree"], {
		error: "launch: bad workspace",
	}),
	shared: z.boolean({ error: "shared must be a boolean" }).optional(),
	resumeSessionId: optStr("resumeSessionId", 200),
	branch: optStr("branch", MAX_REF),
	base: optStr("base", MAX_REF),
	prompt: optStr("prompt", LIMITS.maxBody),
	name: optStr("name", 80),
	tags: z
		.array(z.unknown(), { error: "launch: bad tags" })
		.max(32, "launch: bad tags")
		.optional(),
	native: z
		.boolean({
			error: "Native fallback needs a native harness without managed settings",
		})
		.optional(),
	model: optStr("model", 128),
	effort: optStr("effort", 128),
	profile: optStr("profile", 128),
	copyEnv: z.boolean({ error: "copyEnv must be a boolean" }).optional(),
	parentAgentId: optStr("parentAgentId", 256),
	lineageKind: z
		.enum(["spawn", "fork", "handoff"], { error: "launch: bad lineageKind" })
		.optional(),
	convert: z.literal(true, { error: "launch: bad convert" }).optional(),
	checkpointRef: optStr("checkpointRef", 256),
});

export function parseLaunchParams(raw: unknown): LaunchParams {
	if (!raw || typeof raw !== "object" || Array.isArray(raw))
		fail("bad_request", "launch: params must be an object");
	const res = LaunchSchema.safeParse(raw);
	if (!res.success) {
		const i = res.error.issues[0]!;
		fail(
			"bad_request",
			i.code === "unrecognized_keys"
				? `launch: unknown ${i.keys[0]}`
				: i.message,
		);
	}
	const d = res.data;
	const branch = d.branch?.trim() || undefined;
	const base = d.base?.trim() || undefined;
	if (d.workspace === "current" && (branch || base))
		fail("bad_request", "launch: a branch needs a new worktree");
	for (const ref of [branch, base])
		if (ref !== undefined && (ref.startsWith("-") || /[\s\0]/.test(ref)))
			fail("bad_request", `launch: bad branch name ${ref}`);
	let tags: string[] | undefined;
	if (d.tags !== undefined) {
		const cleaned = d.tags
			.map((t) => (typeof t === "string" ? t.trim().slice(0, 80) : ""))
			.filter(Boolean);
		if (cleaned.length !== d.tags.length)
			fail("bad_request", "launch: tags must be non-empty strings");
		if (cleaned.length) tags = [...new Set(cleaned)];
	}
	if (
		d.native !== undefined &&
		(!d.native ||
			"managed" in LAUNCH_HARNESSES[d.harness] ||
			d.resumeSessionId !== undefined ||
			d.model ||
			d.effort)
	)
		fail(
			"bad_request",
			"Native fallback needs a native harness without managed settings",
		);
	for (const [k, v] of [
		["model", d.model],
		["effort", d.effort],
	] as const) {
		if (v !== undefined && (!validAcpModeId(v) || v !== v.trim()))
			fail("bad_request", `launch: bad ${k}`);
	}
	if ((d.model || d.effort) && !preferredAcpBinary(d.harness))
		fail("bad_request", "First-turn settings require a managed ACP launch");
	const name = d.name?.trim() || undefined;
	const resume = d.resumeSessionId;
	if (
		resume !== undefined &&
		(d.workspace !== "current" ||
			d.prompt ||
			name ||
			d.model ||
			d.effort ||
			!resume ||
			resume.includes("%2F") ||
			/\p{Cc}/u.test(resume) ||
			(!ACP_BINARIES.has(d.harness) &&
				!driverFor(d.harness)?.nativeResume?.valid(resume)))
	)
		fail(
			"bad_request",
			"Cannot resume this session with the requested launch options",
		);
	if (
		d.convert &&
		(!d.parentAgentId?.trim() ||
			d.resumeSessionId !== undefined ||
			d.native ||
			!canConvert(d.harness))
	)
		fail(
			"bad_request",
			"Cannot convert a conversation with the requested launch options",
		);
	return {
		nonce: d.nonce,
		cwd: d.cwd,
		harness: d.harness,
		workspace: d.workspace,
		...defined({
			shared: d.shared === true ? true : undefined,
			native: d.native === true ? (true as const) : undefined,
			resumeSessionId: resume || undefined,
			branch,
			base,
			prompt: d.prompt?.trim() ? d.prompt : undefined,
			name,
			tags,
			model: d.model || undefined,
			effort: d.effort || undefined,
			profile: d.profile?.trim() || undefined,
			copyEnv: d.copyEnv,
			parentAgentId: d.parentAgentId?.trim() || undefined,
			lineageKind: d.lineageKind,
			convert: d.convert,
			checkpointRef: d.checkpointRef?.trim() || undefined,
		}),
	};
}

export interface LaunchTiming {
	pollMs: number;
	readyMs: number;
	terminalMs: number;
	quietPolls: number;
	keepMs: number;
	followMs: number;
	probeMs: number;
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
	send: (
		user: VerifiedUser,
		agentId: string,
		body: string,
		confirm?: boolean,
	) => Promise<ReceiptState | null>;
	commands?: (id: string) => Promise<CommandCatalog>;
	onAgent?: (agentId: string) => void;
	shareAgent?: (agent: Agent, user: VerifiedUser) => void;
	onWorktreeCreated?: (
		worktreePath: string,
		checkpointRef: string,
	) => Promise<void>;
	tmux?: TmuxOptions;
	shell?: string;
	command?: (h: LaunchHarness, resumeArgs?: string[]) => string;
	savedSession?: (id: string) => Agent | undefined;
	conversation?: (
		user: VerifiedUser,
		agentId: string,
	) => Promise<NativeConversation>;
	convert?: (opts: ConvertOptions) => Promise<Conversion>;
	timing?: Partial<LaunchTiming>;
}

/** A conversation that has a native session file on this machine. */
export interface NativeConversation {
	harness: string;
	file: string;
	name: string;
}

interface Resume {
	args: string[];
	/** The id of a converted session: the launch parameters do not have it. */
	sessionId?: string;
	sessionFile?: string;
	lastProbe?: number;
	acp: boolean;
}

interface Running {
	resume?: Resume;
	conversation?: NativeConversation;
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

const HANDED: ReadonlySet<ReceiptState> = new Set([
	"sent",
	"delivered",
	"read",
	"acked",
	"replied",
	"done",
]);

const EFFORT_ARGS: Partial<
	Record<LaunchHarness, (effort: string) => string[]>
> = {
	claude: (e) => ["--effort", e],
	codex: (e) => ["-c", `model_reasoning_effort=${e}`],
	pi: (e) => ["--thinking", e],
	omp: (e) => ["--thinking", e],
};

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

	isHere(m: string | null | undefined): boolean {
		if (!m || m === "local") return true;
		if (m === this.d.machineId()) return true;
		const name = this.d.machine().toLowerCase();
		const want = m.toLowerCase();
		return want === name || want.split(".")[0] === name;
	}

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

	get(id: string): LaunchState | null {
		const active = this.runs.get(id)?.state;
		if (active) return active;
		const saved = this.receipt(id)?.state;
		if (!saved || isFinalStep(saved.step)) return saved ?? null;
		const end = endAfterRestart(saved);
		if (end === "done") return { ...saved, step: "done", detail: null };
		return {
			...saved,
			step: "failed",
			uncertain: true,
			error:
				end === "message-unknown"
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

	start(user: VerifiedUser, raw: unknown): Promise<LaunchState> {
		const parsed = parseLaunchParams(raw);
		const id = launchId(user.login, parsed.nonce);
		const digest = sha256hex(canonicalJson(parsed));
		const held = this.receipt(id);
		const busy = this.starting.get(id);
		const previousDigest = held?.digest ?? busy?.digest;
		if (previousDigest && previousDigest !== digest)
			fail("conflict", "This request ID belongs to a different launch");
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
			fail("not_found", `No launch profile "${p.profile}"`);
		if (!profile) return { params: p, profileTags: [], setupCmd: null };
		const workspace =
			p.workspace === "worktree" || profile.worktree ? "worktree" : "current";
		const mergedPrompt =
			profile.promptPrefix && p.prompt
				? `${profile.promptPrefix.trim()}\n\n${p.prompt}`
				: (p.prompt ?? profile.promptPrefix ?? undefined);
		const canSettings = Boolean(preferredAcpBinary(p.harness));
		const settings = canSettings && (profile.model || profile.effort);
		if (
			(p.native && settings) ||
			(p.resumeSessionId &&
				(settings || mergedPrompt || workspace === "worktree"))
		)
			fail(
				"bad_request",
				`Launch profile "${profile.name}" has settings that a resumed or native session cannot use`,
			);
		return {
			params: {
				...p,
				workspace,
				...defined({
					copyEnv: p.copyEnv === undefined ? profile.copyEnv : undefined,
					model:
						canSettings && !p.model && profile.model
							? profile.model
							: undefined,
					effort:
						canSettings && !p.effort && profile.effort
							? profile.effort
							: undefined,
					prompt: mergedPrompt || undefined,
				}),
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
		if (active) fail("conflict", "This session is already open");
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
				fail(
					"bad_request",
					"This provider did not advertise ACP resume or load",
				);
			resume = { args: ["pulsar", "acp", harness, "--resume", id], acp: true };
		} else {
			const driver = driverFor(harness);
			if (!driver?.nativeResume?.valid(id))
				fail("bad_request", "This session cannot resume with its native CLI");
			const saved = await driver.readSession?.(id);
			if (!saved)
				fail("not_found", "The native session is no longer available");
			const args = driver.nativeResume.args(id, saved);
			if (!args)
				fail("bad_request", "No exact native session file is available");
			original = saved.cwd ?? original;
			let loaded: "busy" | "idle" | null | undefined;
			try {
				loaded = original
					? await driver.nativeResume.loaded?.(id, original)
					: undefined;
			} catch {
				fail(
					"unavailable",
					"Could not check whether the native session is already open",
				);
			}
			if (loaded) fail("conflict", "This session is already open");
			const scan = driver.scan?.discoveryOnly ? undefined : driver.scan;
			const scanned = (await scan?.sessions()) ?? [];
			const rows = Array.isArray(scanned) ? scanned : scanned.sessions;
			if (!scan && saved.sessionFile) {
				const open = await execLsof(["-nP", "-t", "--", saved.sessionFile], {
					timeoutMs: 4000,
					lane: "user",
				});
				if (open.stdout.trim())
					fail("conflict", "The native session file is still open");
				if (open.code !== 1 || open.timedOut)
					fail(
						"unavailable",
						"Could not check whether the native session file is open",
					);
			}
			if (rows.some((row) => row.sessionId === id))
				fail("conflict", "This session is already open");
			if (!Array.isArray(scanned))
				fail(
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
				fail(
					"conflict",
					"The harness has an open session whose identity is still unknown",
				);
			resume = { args, acp: false, sessionFile: saved.sessionFile };
		}
		if (!original || (await this.folder(original)) !== cwd)
			fail("bad_request", "Resume this session in its original folder");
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
		await checkLaunchPolicy(p.harness, cwd, p.resumeSessionId);
		if (p.native && !(await this.verifyNative(p.harness, cwd)))
			fail("bad_request", "The native harness is unavailable in this folder");
		const resume = p.resumeSessionId
			? await this.prepareResume(p.harness, p.resumeSessionId, cwd)
			: undefined;
		// Before the worktree, so that a refusal leaves nothing behind.
		const conversation = p.convert
			? await (this.d.conversation?.(user, p.parentAgentId!) ??
					fail("unsupported", "This service cannot convert conversations"))
			: undefined;
		const worktree =
			p.workspace === "worktree" ? await this.planWorktree(cwd, id, p) : null;
		const dir = worktree
			? join(worktree.path, relative(worktree.root, cwd))
			: cwd;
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
		const run: Running = { state, params: p, digest, resume, conversation };
		const authDir =
			!p.native && !resume && !p.convert && preferredAcpBinary(p.harness)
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

	private async planWorktree(cwd: string, id: string, p: LaunchParams) {
		const root = await worktreeRoot(cwd);
		if (!root) fail("bad_request", `${cwd} is not in a git repo`);
		const branch = p.branch ?? `pulsar/${p.harness}-${id}`;
		const read = { mode: "read" as const };
		if (
			!(await runGit(root, ["check-ref-format", "--branch", branch], read)).ok
		)
			fail("bad_request", `not a valid branch name: ${branch}`);
		if (
			(
				await runGit(
					root,
					["show-ref", "--verify", "--quiet", `refs/heads/${branch}`],
					read,
				)
			).ok
		)
			fail("bad_request", `branch ${branch} already exists`);
		const base = p.base ?? "HEAD";
		if (
			!(
				await runGit(
					root,
					[
						"rev-parse",
						"--verify",
						"--quiet",
						"--end-of-options",
						`${base}^{commit}`,
					],
					read,
				)
			).ok
		)
			fail("bad_request", `no branch or commit ${base}`);
		const path = join(dirname(root), `${basename(root)}-${slug(branch)}`);
		if (await exists_(path)) fail("bad_request", `${path} already exists`);
		return { root, path, branch, base };
	}

	async folder(raw: string): Promise<string> {
		const cwd =
			raw === "~"
				? homedir()
				: raw.startsWith("~/")
					? join(homedir(), raw.slice(2))
					: raw;
		const s = await stat(cwd).catch(() =>
			fail("not_found", `no folder ${cwd} on ${this.d.machine()}`),
		);
		if (!s.isDirectory()) fail("bad_request", `${cwd} is not a folder`);
		return realpath(cwd).catch(() => cwd);
	}

	private async setupWorktree(
		run: Running,
		user: VerifiedUser,
		worktree: { root: string; path: string; branch: string; base: string },
		profileSetupCmd: string | null,
	): Promise<boolean> {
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
		if (!r.ok) {
			this.fail(run, user, `Couldn't create the worktree: ${r.message}`);
			return false;
		}
		const prefs = this.d.store.getProjectPrefs(worktree.root);
		if (run.params.copyEnv ?? prefs?.copyEnv ?? true)
			await copyDetectedEnvFiles(worktree.root, worktree.path).catch(() => []);
		if (run.params.checkpointRef && this.d.onWorktreeCreated) {
			this.set(run, {
				step: "worktree",
				detail: "Applying checkpoint snapshot",
			});
			await this.d.onWorktreeCreated(worktree.path, run.params.checkpointRef);
		}
		const cmd = (profileSetupCmd ?? prefs?.setupCmd)?.trim();
		if (cmd) {
			this.set(run, { step: "worktree", detail: "Running setup command" });
			const setup = await runConfiguredSetupCommand(worktree.path, cmd);
			if (!setup.ok) {
				this.fail(
					run,
					user,
					`Worktree setup command failed: ${(setup.stderr || setup.stdout || `exit ${setup.exitCode}`).slice(0, 240)}`,
				);
				return false;
			}
		}
		return true;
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
		if (
			worktree &&
			!(await this.setupWorktree(run, user, worktree, profileSetupCmd))
		)
			return;
		// The worktree has only the folders of the base commit. tmux starts the
		// shell in a fallback folder when the folder is missing.
		if (worktree && !(await stat(s.cwd).catch(() => null))?.isDirectory())
			return this.fail(
				run,
				user,
				`The folder ${relative(worktree.path, s.cwd)} is not in ${worktree.base}, so the worktree does not have it.`,
			);
		if (run.conversation) {
			this.set(run, {
				step: "starting",
				detail: `Converting the conversation of ${run.conversation.name}`,
			});
			try {
				run.resume = await this.convert(run, run.conversation);
			} catch (e) {
				return this.fail(
					run,
					user,
					`Couldn't convert the conversation: ${(e as Error).message}`,
				);
			}
		}
		const { model, effort } = run.params;
		// A converted session gets its settings as options of the native CLI.
		const configured = !run.conversation && !!(model || effort);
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
				run.resume?.sessionId ?? run.params.resumeSessionId,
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
				if (
					!(s.harness === "codex" && run.resume?.acp === false) &&
					agent.meta.sessionFrom !== "tab" &&
					agent.meta.tmux !== pane
				)
					agent.meta.tmux = pane;
				if (agent.id !== s.agentId) this.d.onAgent?.(agent.id);
				if (!named && (run.params.name || launchTags.length > 0)) {
					this.d.registry.setIdentity(
						agent,
						defined({
							name: run.params.name || undefined,
							tagsAdd: launchTags.length > 0 ? launchTags : undefined,
						}),
					);
					named = true;
				}
				if (!lineageRecorded && run.params.parentAgentId) {
					this.d.store.setLineage(
						agent.id,
						// A hub names this machine's agents with the machine id.
						run.params.parentAgentId.startsWith(`${this.d.machineId()}/`)
							? run.params.parentAgentId.slice(this.d.machineId().length + 1)
							: run.params.parentAgentId,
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
				terminalSince = null;
				readyFrom = Date.now();
				quiet = 0;
			}
			const confirmed =
				!!agent &&
				(!configured ||
					((!model || agent.model === model) &&
						(!effort || agent.meta.acpEffort === effort)));
			this.set(run, {
				step: "waiting",
				detail:
					configured && !confirmed
						? "Waiting for the provider to confirm first-turn settings"
						: null,
				agentId,
			});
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

	private async convert(
		run: Running,
		source: NativeConversation,
	): Promise<Resume> {
		const { harness, cwd, branch } = run.state;
		const made = await (this.d.convert ?? convertInWorker)({
			from: source.harness,
			to: harness,
			file: source.file,
			cwd,
			branch,
			title: run.params.name ?? source.name,
		});
		const args = driverFor(harness)?.nativeResume?.args(made.sessionId, {
			cwd,
			lastSeen: Date.now(),
			sessionFile: made.file,
		});
		if (!args) throw new Error(`${harness} cannot resume a session`);
		const { model, effort } = run.params;
		return {
			args: [
				...args,
				...(model ? ["--model", model] : []),
				...(effort ? EFFORT_ARGS[harness]!(effort) : []),
			],
			acp: false,
			sessionId: made.sessionId,
			sessionFile: made.file,
		};
	}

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
					const owners = await execLsof(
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
		if (isFinalStep(s.step)) return;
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
		if (isFinalStep(run.state.step)) return;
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
				...defined({ error: error || undefined }),
			}),
			ok,
		});
	}

	private prune(now = Date.now()) {
		for (const [id, r] of this.runs)
			if (
				now - r.state.updatedAt > this.t.keepMs &&
				(isFinalStep(r.state.step) || (!r.digest && !this.following.has(id)))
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

	private followed(run: Running, event: FollowEvent) {
		const { step, updatedAt, reconnecting = false } = run.state;
		return followTransition({ step, updatedAt, reconnecting }, event);
	}

	private lost(run: Running) {
		if (!this.followed(run, { type: "lost" })) return;
		run.state = { ...run.state, reconnecting: true };
		this.emit(run);
	}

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
		if (held && !this.followed(held, { type: "report", ...initial }))
			return held.state;
		run.state = initial;
		this.runs.set(id, run);
		this.emit(run);
		if (isFinalStep(run.state.step) || this.following.has(id))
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
				!isFinalStep(run.state.step) &&
				Date.now() < until
			) {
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
					if (
						l.step === "done" &&
						l.agentId &&
						!this.d.registry.find(l.agentId)
					) {
						doneSeen ??= Date.now();
						if (Date.now() - doneSeen < 15_000) continue;
					}
					if (!this.followed(run, { type: "report", ...l })) continue;
					const changed =
						l.updatedAt !== run.state.updatedAt ||
						l.step !== run.state.step ||
						run.state.reconnecting;
					run.state = l;
					if (changed) this.emit(run);
				} catch {
					if (++misses === 3) this.lost(run);
				}
			}
			if (!controller.signal.aborted) this.lost(run);
		})().finally(() => {
			if (this.following.get(id) === controller) this.following.delete(id);
		});
		return { ...run.state };
	}

	async read(
		principal: Principal,
		machine: string | null,
		req: LaunchRead,
	): Promise<unknown> {
		if (principal.kind !== "human")
			fail("forbidden", "only the human operator starts agents");
		const m = machine ?? "";
		if (this.isHere(m)) return this.readHere(principal, req);
		const pool = this.d.registry.pool;
		const id = this.peerId(m);
		if (!pool || !id) fail("not_found", `no machine ${m}`);
		if (!pool.launchRead) fail("unreachable", "no other machines are linked");
		const r = await pool.launchRead(id, req, principal);
		if (req.op === "launch.status" || req.op === "launch.receipt") {
			if (r === null) return null;
			return this.follow(id, r as LaunchState, principal);
		}
		return r;
	}

	async readHere(principal: Principal, req: LaunchRead): Promise<unknown> {
		if (principal.kind !== "human")
			fail("forbidden", "only the human operator starts agents");
		switch (req.op) {
			case "launch.status": {
				const s = this.get(String(req.id));
				if (!s || s.id.includes("/")) fail("not_found", `no launch ${req.id}`);
				return s;
			}
			case "launch.receipt":
				if (!NONCE.test(req.nonce)) fail("bad_request", "launch: bad nonce");
				return this.get(launchId(principal.login, req.nonce));
			case "launch.options":
				return this.options();
			case "launch.refs":
				return this.refs(String(req.cwd).slice(0, MAX_PATH));
			default:
				fail("bad_request", "unknown launch read");
		}
	}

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
			...defined({
				envFiles: cwd
					? await detectEnvFiles(await this.folder(cwd).catch(() => cwd))
					: undefined,
			}),
			harnesses: await Promise.all(
				HARNESS_IDS.map(async (id) => {
					const entry = LAUNCH_HARNESSES[id];
					const binary = preferredAcpBinary(id);
					const acp =
						binary !== undefined &&
						installed?.has("pulsar") &&
						installed.has(binary);
					const native = !("managed" in entry) && installed?.has(entry.bin);
					const mode: "acp" | "native" | undefined = acp
						? "acp"
						: native
							? "native"
							: undefined;
					return {
						id,
						label: entry.label,
						installed: mode !== undefined,
						...defined({
							mode,
							settings: acp ? await this.settingHints(id) : undefined,
							converts: canConvert(id) || undefined,
						}),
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

	private async installed(): Promise<Set<string> | null> {
		const c = this.harnessCache;
		if (c && Date.now() - c.at < 5 * 60_000) return c.ids;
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
		if (!r.ok || r.timedOut) return null;
		return parseProbe(r.stdout);
	}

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
