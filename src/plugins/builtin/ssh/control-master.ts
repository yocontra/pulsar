import { spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { chmod, lstat, mkdir } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { Readable, Writable } from "node:stream";
import { stateDir } from "../../../paths.ts";

export const SSH_DEFAULT_CONNECT_TIMEOUT_SEC = 10;
export const SSH_DEFAULT_CONTROL_PERSIST_SEC = 300;
const MAX_UNIX_SOCKET_PATH = 103;
const CONTROL_HASH_BYTES = 40; // OpenSSH %C expands to a 40-char SHA1 hex hash.
const CONTROL_TMP_SUFFIX_BYTES = 17; // OpenSSH appends ".XXXXXXXXXXXXXXXX".
const DEFAULT_MAX_OUTPUT_BYTES = 2 * 1024 * 1024;
const DEFAULT_EXEC_TIMEOUT_MS = 15_000;

export const FORBIDDEN_SECRET_FIELDS = [
	"password",
	"passphrase",
	"privatekey",
	"keycontent",
	"sshpass",
	"identitykey",
	"privatekeycontent",
	"privatekeypem",
] as const;

const FORBIDDEN_SECRET_SET = new Set<string>(FORBIDDEN_SECRET_FIELDS);
const HOST_ID_RE = /^[a-zA-Z0-9][a-zA-Z0-9._-]{0,63}$/;
const HOSTNAME_RE = /^[a-zA-Z0-9](?:[a-zA-Z0-9._-]{0,251}[a-zA-Z0-9])?$/;
const IPV6_RE = /^[0-9a-fA-F:]{2,45}$/;
const USERNAME_RE = /^[a-zA-Z_][a-zA-Z0-9._-]{0,31}$/;
function hasControlChar(value: string): boolean {
	for (let i = 0; i < value.length; i++) {
		const code = value.charCodeAt(i);
		if (code <= 0x1f || code === 0x7f) return true;
	}
	return false;
}

export interface SshHostConfig {
	readonly id: string;
	readonly host: string;
	readonly user?: string;
	readonly port?: number;
	readonly identityFile?: string;
	readonly defaultCwd?: string;
	readonly label?: string;
	readonly addedAt: number;
}

export interface SshHostInput {
	readonly id?: unknown;
	readonly name?: unknown;
	readonly target?: unknown;
	readonly host?: unknown;
	readonly user?: unknown;
	readonly port?: unknown;
	readonly identityFile?: unknown;
	readonly defaultCwd?: unknown;
	readonly label?: unknown;
	readonly addedAt?: unknown;
	readonly [key: string]: unknown;
}

export interface SshExecRequest {
	readonly bin: "ssh" | "ssh-keyscan";
	readonly args: readonly string[];
	readonly timeoutMs?: number;
	readonly maxOutputBytes?: number;
	readonly stdin?: string;
	readonly signal?: AbortSignal;
}

export interface SshExecResult {
	readonly code: number;
	readonly stdout: string;
	readonly stderr: string;
	readonly timedOut?: boolean;
	readonly truncated?: boolean;
}

export interface SshStreamHandle {
	readonly stdin: Writable;
	readonly stdout: Readable;
	readonly stderr: Readable;
	readonly exited: Promise<number>;
	close(): void;
}

export interface SshRunner {
	exec(req: SshExecRequest): Promise<SshExecResult>;
	openStream?(req: {
		bin: "ssh";
		args: readonly string[];
		signal?: AbortSignal;
	}): SshStreamHandle;
	which?(bin: string): Promise<string | null>;
}

export interface SshHostProbeResult {
	readonly ok: boolean;
	readonly reachable: boolean;
	readonly hostId: string;
	readonly target: string;
	readonly latencyMs: number;
	readonly remoteUname?: string;
	readonly hostKeyType?: string;
	readonly hostKeyFingerprint?: string;
	readonly error?: string;
}

export interface SshArgsOptions {
	readonly controlDir?: string;
	readonly connectTimeoutSec?: number;
	readonly controlPersistSec?: number;
	readonly pty?: boolean;
	readonly disablePty?: boolean;
	readonly controlCommand?: "check" | "exit" | "stop";
}

function normalizeKeyName(key: string): string {
	return key.toLowerCase().replaceAll("_", "").replaceAll("-", "");
}

/** Reject any object containing forbidden password or private key fields. */
export function assertNoSecretFields(value: unknown, path = "config"): void {
	if (!value || typeof value !== "object") return;
	if (Array.isArray(value)) {
		for (let i = 0; i < value.length; i++) {
			assertNoSecretFields(value[i], `${path}[${i}]`);
		}
		return;
	}
	for (const [k, v] of Object.entries(value as Record<string, unknown>)) {
		if (FORBIDDEN_SECRET_SET.has(normalizeKeyName(k))) {
			throw new Error(
				`forbidden field "${k}" in ${path}: Pulsar SSH only uses ~/.ssh/config, ssh-agent, and -i <identityFile> paths`,
			);
		}
		if (v && typeof v === "object") {
			assertNoSecretFields(v, `${path}.${k}`);
		}
	}
}

export function validateHostId(raw: unknown): string {
	if (typeof raw !== "string" || !raw) {
		throw new Error("host id must be a non-empty string");
	}
	if (raw.startsWith("-")) {
		throw new Error(`host id "${raw}" must not start with "-"`);
	}
	if (!HOST_ID_RE.test(raw)) {
		throw new Error(
			`invalid host id "${raw}": use letters, digits, ".", "_", or "-" (1-64 chars, starting with alphanumeric)`,
		);
	}
	return raw;
}

export function validateHostname(raw: unknown): string {
	if (typeof raw !== "string" || !raw) {
		throw new Error("host alias or hostname must be a non-empty string");
	}
	if (raw.startsWith("-")) {
		throw new Error(`hostname "${raw}" must not start with "-"`);
	}
	if (hasControlChar(raw) || /\s/.test(raw)) {
		throw new Error(`hostname "${raw}" contains whitespace or control chars`);
	}
	if (HOSTNAME_RE.test(raw)) return raw;
	if (raw.includes(":") && IPV6_RE.test(raw)) return raw;
	throw new Error(
		`invalid hostname or SSH alias "${raw}": disallowed characters`,
	);
}

export function validateUsername(raw: unknown): string {
	if (typeof raw !== "string" || !raw) {
		throw new Error("username must be a non-empty string");
	}
	if (raw.startsWith("-")) {
		throw new Error(`username "${raw}" must not start with "-"`);
	}
	if (!USERNAME_RE.test(raw)) {
		throw new Error(`invalid POSIX username "${raw}"`);
	}
	return raw;
}

export function validatePort(raw: unknown): number {
	let num: number;
	if (typeof raw === "number") {
		num = raw;
	} else if (typeof raw === "string" && /^\d+$/.test(raw.trim())) {
		num = Number(raw.trim());
	} else {
		throw new Error(`invalid SSH port "${String(raw)}": expected 1-65535`);
	}
	if (!Number.isInteger(num) || num < 1 || num > 65535) {
		throw new Error(`invalid SSH port "${String(raw)}": expected 1-65535`);
	}
	return num;
}

export function validateIdentityFile(raw: unknown): string {
	if (typeof raw !== "string" || !raw) {
		throw new Error("identityFile must be a non-empty path");
	}
	if (raw.trimStart().startsWith("-")) {
		throw new Error(`identityFile "${raw}" must not start with "-"`);
	}
	if (raw.includes("%")) {
		throw new Error(`identityFile "${raw}" must not contain "%" tokens`);
	}
	if (hasControlChar(raw)) {
		throw new Error("identityFile must not contain null or control characters");
	}
	return raw;
}

export function validateRemotePath(raw: unknown): string {
	if (typeof raw !== "string" || !raw) {
		throw new Error("remote path must be a non-empty string");
	}
	if (hasControlChar(raw)) {
		throw new Error("remote path must not contain null or control characters");
	}
	return raw;
}

export function parseSshTarget(raw: unknown): { user?: string; host: string } {
	if (typeof raw !== "string" || !raw) {
		throw new Error("SSH target must be a non-empty string");
	}
	if (raw.startsWith("-")) {
		throw new Error(`SSH target "${raw}" must not start with "-"`);
	}
	if (hasControlChar(raw) || /\s/.test(raw)) {
		throw new Error(`SSH target "${raw}" contains whitespace or control chars`);
	}
	const parts = raw.split("@");
	if (parts.length === 1) {
		return { host: validateHostname(parts[0]) };
	}
	if (parts.length === 2) {
		const [userPart, hostPart] = parts;
		return {
			user: validateUsername(userPart),
			host: validateHostname(hostPart),
		};
	}
	throw new Error(`invalid SSH target "${raw}": multiple "@" characters`);
}

export function formatSshTarget(
	host: Pick<SshHostConfig, "user" | "host">,
): string {
	return host.user ? `${host.user}@${host.host}` : host.host;
}

export function validateSshHostInput(
	input: unknown,
	now = Date.now(),
): SshHostConfig {
	if (!input || typeof input !== "object" || Array.isArray(input)) {
		throw new Error("SSH host config must be an object");
	}
	assertNoSecretFields(input, "sshHost");
	const obj = input as SshHostInput;

	const idRaw = obj.id !== undefined ? obj.id : obj.name;
	const id = validateHostId(idRaw);

	let host: string;
	let user: string | undefined;
	if (obj.target !== undefined && obj.target !== "") {
		const parsed = parseSshTarget(obj.target);
		host = parsed.host;
		user = parsed.user;
		if (obj.user !== undefined && obj.user !== "") {
			user = validateUsername(obj.user);
		}
	} else {
		host = validateHostname(obj.host);
		if (obj.user !== undefined && obj.user !== "") {
			user = validateUsername(obj.user);
		}
	}

	const port =
		obj.port !== undefined && obj.port !== "" && obj.port !== null
			? validatePort(obj.port)
			: undefined;
	const identityFile =
		obj.identityFile !== undefined &&
		obj.identityFile !== "" &&
		obj.identityFile !== null
			? validateIdentityFile(obj.identityFile)
			: undefined;
	const defaultCwd =
		obj.defaultCwd !== undefined &&
		obj.defaultCwd !== "" &&
		obj.defaultCwd !== null
			? validateRemotePath(obj.defaultCwd)
			: undefined;
	const label =
		typeof obj.label === "string" && obj.label.trim()
			? obj.label.trim().slice(0, 80)
			: undefined;
	const addedAt =
		typeof obj.addedAt === "number" && Number.isFinite(obj.addedAt)
			? obj.addedAt
			: now;

	return {
		id,
		host,
		...(user !== undefined ? { user } : {}),
		...(port !== undefined ? { port } : {}),
		...(identityFile !== undefined ? { identityFile } : {}),
		...(defaultCwd !== undefined ? { defaultCwd } : {}),
		...(label !== undefined ? { label } : {}),
		addedAt,
	};
}

export interface StoredHostsFile {
	readonly version: 1;
	readonly hosts: SshHostConfig[];
}

export function parseStoredHosts(raw: unknown): SshHostConfig[] {
	const list = Array.isArray(raw)
		? raw
		: raw &&
				typeof raw === "object" &&
				Array.isArray((raw as { hosts?: unknown }).hosts)
			? (raw as { hosts: unknown[] }).hosts
			: [];
	const seen = new Set<string>();
	const out: SshHostConfig[] = [];
	for (const entry of list) {
		try {
			const cfg = validateSshHostInput(entry);
			if (seen.has(cfg.id)) continue;
			seen.add(cfg.id);
			out.push(cfg);
		} catch {
			// Skip invalid or secret-bearing entries when loading from disk.
		}
	}
	return out;
}

/** Single-quote a string safely for remote POSIX shell execution. */
export function shellQuotePosix(arg: string): string {
	if (arg.includes("\0")) {
		throw new Error("remote argument must not contain null bytes");
	}
	return `'${arg.replaceAll("'", "'\\''")}'`;
}

/** Resolve a private ControlMaster socket directory within Unix socket length limits. */
export function resolveControlDir(preferredBase?: string): string {
	const uid = process.getuid?.() ?? 0;
	const candidates = [
		...(preferredBase ? [preferredBase] : [join(stateDir(), "ssh-cm")]),
		join(tmpdir(), `pulsar-ssh-${uid}`),
		join("/tmp", `pulsar-ssh-${uid}`),
	];
	const overhead = 1 + CONTROL_HASH_BYTES + CONTROL_TMP_SUFFIX_BYTES;
	for (const dir of candidates) {
		if (Buffer.byteLength(dir, "utf8") + overhead <= MAX_UNIX_SOCKET_PATH) {
			return dir;
		}
	}
	return join("/tmp", `p-ssh-${uid}`);
}

/** Ensure the ControlMaster socket directory exists with private 0700 permissions. */
export async function ensureControlDir(
	dir = resolveControlDir(),
): Promise<string> {
	await mkdir(dir, { recursive: true, mode: 0o700 });
	const st = await lstat(dir);
	if (!st.isDirectory()) {
		throw new Error(`SSH control path "${dir}" is not a regular directory`);
	}
	const uid = process.getuid?.();
	if (uid !== undefined && st.uid !== uid) {
		throw new Error(
			`SSH control directory "${dir}" is owned by uid ${st.uid}, expected ${uid}`,
		);
	}
	// Windows has no POSIX mode bits: stat always reports group and other access.
	if (process.platform !== "win32" && (st.mode & 0o077) !== 0) {
		await chmod(dir, 0o700);
		const recheck = await lstat(dir);
		if ((recheck.mode & 0o077) !== 0) {
			throw new Error(`SSH control directory "${dir}" must have mode 0700`);
		}
	}
	return dir;
}

/** Build a safe argv array for `ssh` (never shell-interpolated). */
export function buildSshArgs(
	host: SshHostConfig,
	remoteCommand?: string,
	opts: SshArgsOptions = {},
): string[] {
	const safeHost = validateHostname(host.host);
	const safeUser =
		host.user !== undefined ? validateUsername(host.user) : undefined;
	const safePort =
		host.port !== undefined ? validatePort(host.port) : undefined;
	const safeIdentity =
		host.identityFile !== undefined
			? validateIdentityFile(host.identityFile)
			: undefined;

	const connectTimeout =
		opts.connectTimeoutSec !== undefined &&
		Number.isInteger(opts.connectTimeoutSec) &&
		opts.connectTimeoutSec >= 1 &&
		opts.connectTimeoutSec <= 120
			? opts.connectTimeoutSec
			: SSH_DEFAULT_CONNECT_TIMEOUT_SEC;
	const persist =
		opts.controlPersistSec !== undefined &&
		Number.isInteger(opts.controlPersistSec) &&
		opts.controlPersistSec >= 0 &&
		opts.controlPersistSec <= 86_400
			? opts.controlPersistSec
			: SSH_DEFAULT_CONTROL_PERSIST_SEC;

	const args: string[] = [
		"-o",
		"ControlMaster=auto",
		"-o",
		`ControlPersist=${persist}`,
		"-o",
		"BatchMode=yes",
		"-o",
		`ConnectTimeout=${connectTimeout}`,
	];

	if (opts.controlDir) {
		// ssh splits an option value at spaces unless it is quoted.
		const path = join(opts.controlDir, "%C");
		args.push("-o", `ControlPath=${/\s/.test(path) ? `"${path}"` : path}`);
	}
	if (opts.controlCommand) {
		args.push("-O", opts.controlCommand);
	}
	if (opts.pty) {
		args.push("-tt");
	} else if (opts.disablePty) {
		args.push("-T");
	}
	if (safePort !== undefined) {
		args.push("-p", String(safePort));
	}
	if (safeIdentity !== undefined) {
		args.push("-i", safeIdentity);
	}
	if (safeUser !== undefined) {
		args.push("-l", safeUser);
	}

	args.push("--", safeHost);
	if (remoteCommand !== undefined && remoteCommand !== "") {
		if (remoteCommand.includes("\0")) {
			throw new Error("remote SSH command must not contain null bytes");
		}
		args.push(remoteCommand);
	}
	return args;
}

/** Build a safe argv array for `ssh-keyscan`. */
export function buildSshKeyscanArgs(
	host: SshHostConfig,
	timeoutSec = 5,
): string[] {
	const safeHost = validateHostname(host.host);
	const safePort =
		host.port !== undefined ? validatePort(host.port) : undefined;
	const safeTimeout =
		Number.isInteger(timeoutSec) && timeoutSec >= 1 && timeoutSec <= 30
			? timeoutSec
			: 5;
	const args: string[] = ["-T", String(safeTimeout)];
	if (safePort !== undefined) {
		args.push("-p", String(safePort));
	}
	args.push("--", safeHost);
	return args;
}

/** Parse the first host key from `ssh-keyscan` output and compute its SHA256 fingerprint. */
export function parseHostKeyFingerprint(
	output: string,
): { keyType: string; fingerprint: string } | null {
	const lines = output.split(/\r?\n/);
	for (const raw of lines) {
		const line = raw.trim();
		if (!line || line.startsWith("#")) continue;
		const keygenMatch =
			/^\d+\s+(SHA256:[A-Za-z0-9+/=]+)\s+.*\(([^)]+)\)\s*$/.exec(line);
		if (keygenMatch) {
			return {
				fingerprint: keygenMatch[1]!,
				keyType: keygenMatch[2]!.toLowerCase(),
			};
		}
		const parts = line.split(/\s+/);
		if (parts.length >= 3) {
			const keyType = parts[1]!;
			const keyB64 = parts[2]!;
			if (/^[a-z0-9-]+$/i.test(keyType) && /^[A-Za-z0-9+/=]+$/.test(keyB64)) {
				const rawBytes = Buffer.from(keyB64, "base64");
				if (rawBytes.length > 0) {
					const digest = createHash("sha256")
						.update(rawBytes)
						.digest("base64")
						.replace(/=+$/, "");
					return { keyType, fingerprint: `SHA256:${digest}` };
				}
			}
		}
	}
	return null;
}

/** Probe SSH connectivity and gather host-key fingerprint without storing secrets. */
export async function probeSshHost(
	runner: SshRunner,
	host: SshHostConfig,
	opts: { controlDir?: string; timeoutMs?: number; scanHostKey?: boolean } = {},
): Promise<SshHostProbeResult> {
	const start = Date.now();
	const target = formatSshTarget(host);
	const controlDir = opts.controlDir;
	const args = buildSshArgs(host, "echo __PULSAR_SSH_OK__ && uname -srm", {
		controlDir,
		disablePty: true,
	});

	let hostKeyType: string | undefined;
	let hostKeyFingerprint: string | undefined;
	if (opts.scanHostKey !== false) {
		try {
			const scan = await runner.exec({
				bin: "ssh-keyscan",
				args: buildSshKeyscanArgs(host),
				timeoutMs: Math.min(opts.timeoutMs ?? 10_000, 10_000),
			});
			if (scan.code === 0 && scan.stdout) {
				const fp = parseHostKeyFingerprint(scan.stdout);
				if (fp) {
					hostKeyType = fp.keyType;
					hostKeyFingerprint = fp.fingerprint;
				}
			}
		} catch {
			// Host-key fingerprint scan is best-effort for alias hosts defined in ~/.ssh/config.
		}
	}

	try {
		const res = await runner.exec({
			bin: "ssh",
			args,
			timeoutMs: opts.timeoutMs ?? 12_000,
		});
		const latencyMs = Math.max(0, Date.now() - start);
		if (res.code === 0 && res.stdout.includes("__PULSAR_SSH_OK__")) {
			const lines = res.stdout
				.split(/\r?\n/)
				.map((l) => l.trim())
				.filter(Boolean);
			const idx = lines.indexOf("__PULSAR_SSH_OK__");
			const remoteUname = idx >= 0 ? lines[idx + 1] : undefined;
			return {
				ok: true,
				reachable: true,
				hostId: host.id,
				target,
				latencyMs,
				...(remoteUname ? { remoteUname } : {}),
				...(hostKeyType ? { hostKeyType } : {}),
				...(hostKeyFingerprint ? { hostKeyFingerprint } : {}),
			};
		}
		const detail =
			res.stderr.trim() ||
			(res.timedOut
				? "SSH connection timed out"
				: `ssh exited with ${res.code}`);
		return {
			ok: false,
			reachable: false,
			hostId: host.id,
			target,
			latencyMs,
			...(hostKeyType ? { hostKeyType } : {}),
			...(hostKeyFingerprint ? { hostKeyFingerprint } : {}),
			error: detail,
		};
	} catch (err) {
		return {
			ok: false,
			reachable: false,
			hostId: host.id,
			target,
			latencyMs: Math.max(0, Date.now() - start),
			...(hostKeyType ? { hostKeyType } : {}),
			...(hostKeyFingerprint ? { hostKeyFingerprint } : {}),
			error: err instanceof Error ? err.message : String(err),
		};
	}
}

/** Close an existing ControlMaster socket cleanly. */
export async function closeControlMaster(
	runner: SshRunner,
	host: SshHostConfig,
	controlDir: string,
): Promise<boolean> {
	try {
		const args = buildSshArgs(host, undefined, {
			controlDir,
			controlCommand: "exit",
		});
		const res = await runner.exec({ bin: "ssh", args, timeoutMs: 5_000 });
		return res.code === 0;
	} catch {
		return false;
	}
}

async function defaultWhich(bin: string): Promise<string | null> {
	const pathEnv = process.env.PATH ?? "";
	const win = process.platform === "win32";
	const file = win && !/\.exe$/i.test(bin) ? `${bin}.exe` : bin;
	for (const entry of pathEnv.split(win ? ";" : ":")) {
		if (!entry) continue;
		const full = join(entry, file);
		try {
			const st = await lstat(full);
			if (st.isFile() || st.isSymbolicLink()) return full;
		} catch {}
	}
	return null;
}

/** Default production SshRunner backed by `node:child_process.spawn` (shell: false). */
export const spawnSshRunner: SshRunner = {
	which: defaultWhich,
	exec(req: SshExecRequest): Promise<SshExecResult> {
		const timeoutMs = req.timeoutMs ?? DEFAULT_EXEC_TIMEOUT_MS;
		const maxBytes = req.maxOutputBytes ?? DEFAULT_MAX_OUTPUT_BYTES;
		return new Promise((resolvePromise) => {
			let settled = false;
			let timedOut = false;
			let truncated = false;
			const stdoutChunks: Buffer[] = [];
			const stderrChunks: Buffer[] = [];
			let stdoutBytes = 0;
			let stderrBytes = 0;

			const finish = (code: number) => {
				if (settled) return;
				settled = true;
				clearTimeout(timer);
				req.signal?.removeEventListener("abort", onAbort);
				resolvePromise({
					code,
					stdout: Buffer.concat(stdoutChunks).toString("utf8"),
					stderr: Buffer.concat(stderrChunks).toString("utf8"),
					...(timedOut ? { timedOut: true } : {}),
					...(truncated ? { truncated: true } : {}),
				});
			};

			const child = spawn(req.bin, [...req.args], {
				shell: false,
				stdio: ["pipe", "pipe", "pipe"],
			});

			const onAbort = () => {
				timedOut = true;
				try {
					child.kill("SIGTERM");
				} catch {}
			};

			const timer = setTimeout(() => {
				timedOut = true;
				try {
					child.kill("SIGTERM");
				} catch {}
				setTimeout(() => {
					try {
						child.kill("SIGKILL");
					} catch {}
				}, 1_000).unref();
			}, timeoutMs);
			timer.unref?.();

			if (req.signal?.aborted) {
				onAbort();
			} else {
				req.signal?.addEventListener("abort", onAbort, { once: true });
			}

			child.stdout.on("data", (chunk: Buffer) => {
				if (stdoutBytes >= maxBytes) {
					truncated = true;
					return;
				}
				const remain = maxBytes - stdoutBytes;
				if (chunk.length > remain) {
					stdoutChunks.push(chunk.subarray(0, remain));
					stdoutBytes = maxBytes;
					truncated = true;
				} else {
					stdoutChunks.push(chunk);
					stdoutBytes += chunk.length;
				}
			});

			child.stderr.on("data", (chunk: Buffer) => {
				if (stderrBytes >= maxBytes) return;
				const remain = maxBytes - stderrBytes;
				if (chunk.length > remain) {
					stderrChunks.push(chunk.subarray(0, remain));
					stderrBytes = maxBytes;
				} else {
					stderrChunks.push(chunk);
					stderrBytes += chunk.length;
				}
			});

			child.on("error", (err) => {
				stderrChunks.push(Buffer.from(err.message));
				finish(127);
			});

			// A child of ssh, such as a ProxyCommand, can keep the pipes open.
			child.on("exit", () => {
				if (!timedOut) return;
				setTimeout(() => {
					child.stdout.destroy();
					child.stderr.destroy();
				}, 500).unref();
			});

			child.on("close", (code) => {
				finish(code ?? 1);
			});

			if (req.stdin !== undefined) {
				child.stdin.end(req.stdin);
			} else {
				child.stdin.end();
			}
		});
	},
	openStream(req): SshStreamHandle {
		const child = spawn(req.bin, [...req.args], {
			shell: false,
			stdio: ["pipe", "pipe", "pipe"],
		});
		const onAbort = () => {
			try {
				child.kill("SIGTERM");
			} catch {}
		};
		if (req.signal?.aborted) {
			onAbort();
		} else {
			req.signal?.addEventListener("abort", onAbort, { once: true });
		}
		const exited = new Promise<number>((resolvePromise) => {
			child.once("close", (code) => {
				req.signal?.removeEventListener("abort", onAbort);
				resolvePromise(code ?? 1);
			});
			child.once("error", () => {
				req.signal?.removeEventListener("abort", onAbort);
				resolvePromise(127);
			});
		});
		return {
			stdin: child.stdin,
			stdout: child.stdout,
			stderr: child.stderr,
			exited,
			close() {
				req.signal?.removeEventListener("abort", onAbort);
				try {
					child.kill("SIGTERM");
				} catch {}
			},
		};
	},
};
