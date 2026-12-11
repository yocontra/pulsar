import type { Stats } from "node:fs";
import { type FileHandle, open } from "node:fs/promises";

const CHUNK = 256 * 1024;
const MAX_ROW = 4 * 1024 * 1024;
const CACHE_SIZE = 64;

const codexEvent = Buffer.from('"thread_settings_applied"');
const fields = {
	claude: Buffer.from('"permissionMode"'),
	codex: Buffer.from('"turn_context"'),
};
export const claudeModes = new Set([
	"default",
	"acceptEdits",
	"bypassPermissions",
	"auto",
	"dontAsk",
	"plan",
]);

type Harness = keyof typeof fields;
type CodexSettings = {
	collaboration_mode?: { mode?: unknown };
	approval_policy?: unknown;
	sandbox_policy?: { type?: unknown };
	permission_profile?: { type?: unknown };
};
type ModeRow = {
	type?: unknown;
	sessionId?: unknown;
	permissionMode?: unknown;
	isSidechain?: unknown;
	payload?: CodexSettings & {
		type?: unknown;
		thread_id?: unknown;
		thread_settings?: CodexSettings;
	};
};

export type RecordedSettings = {
	mode: string | null;
	permissionPolicy?: string;
	nativeYolo?: boolean;
};

function recordedRow(
	harness: Harness,
	line: Buffer,
	sessionId: string,
): RecordedSettings | null {
	if (
		!line.includes(fields[harness]) &&
		!(harness === "codex" && line.includes(codexEvent))
	)
		return null;
	try {
		const row: ModeRow | null = JSON.parse(line.toString("utf8"));
		if (harness === "codex") {
			const payload = row?.payload;
			const settings =
				row?.type === "turn_context"
					? payload
					: row?.type === "event_msg" &&
							payload?.type === "thread_settings_applied" &&
							payload.thread_id === sessionId
						? payload.thread_settings
						: null;
			if (!settings) return null;
			const mode = settings.collaboration_mode?.mode;
			const approval = settings.approval_policy;
			const profile = settings.permission_profile?.type;
			const sandbox =
				settings.sandbox_policy?.type ??
				(profile === "disabled" ? "danger-full-access" : profile);
			const current = mode === "default" || mode === "plan" ? mode : null;
			if (
				typeof approval === "string" &&
				typeof sandbox === "string" &&
				/^[a-z_-]{1,40}$/.test(approval) &&
				/^[a-z_-]{1,48}$/.test(sandbox)
			)
				return {
					mode: current,
					permissionPolicy: `${approval} · ${sandbox}`,
					nativeYolo: approval === "never" && sandbox === "danger-full-access",
				};
			return current ? { mode: current } : null;
		}
		if (
			!row ||
			row.sessionId !== sessionId ||
			(row.type === "permission-mode"
				? row.isSidechain !== undefined && row.isSidechain !== false
				: row.type !== "user" || row.isSidechain !== false)
		)
			return null;
		const mode = row.permissionMode;
		return typeof mode === "string" && claudeModes.has(mode) ? { mode } : null;
	} catch {
		return null;
	}
}

async function latestMode(
	file: FileHandle,
	harness: Harness,
	size: number,
	sessionId: string,
): Promise<RecordedSettings | null> {
	const latest: RecordedSettings = { mode: null };
	let pieces: Buffer[] = [];
	let length = 0;
	let complete = false;
	for (let end = size; end > 0; ) {
		const start = Math.max(0, end - CHUNK);
		const block = Buffer.allocUnsafe(end - start);
		const { bytesRead } = await file.read(block, 0, block.length, start);
		if (bytesRead !== block.length)
			throw new Error("Mode log changed during read");
		for (let right = block.length; right > 0; ) {
			const newline = block.lastIndexOf(10, right - 1);
			const segment = block.subarray(newline + 1, right);
			if (complete) {
				length += segment.length;
				if (length <= MAX_ROW) pieces.push(segment);
				else pieces = [];
			}
			if (newline >= 0 || start === 0) {
				if (complete && length > 0 && length <= MAX_ROW) {
					const line =
						pieces.length === 1
							? pieces[0]!
							: Buffer.concat(pieces.reverse(), length);
					const mode = recordedRow(harness, line, sessionId);
					if (mode) {
						if (harness !== "codex") return mode;
						latest.mode ??= mode.mode;
						if (!latest.permissionPolicy && "permissionPolicy" in mode) {
							latest.permissionPolicy = mode.permissionPolicy;
							latest.nativeYolo = mode.nativeYolo;
						}
						if (latest.mode && latest.permissionPolicy) return latest;
					}
				}
				complete = true;
				length = 0;
				pieces = [];
			}
			right = newline;
		}
		end = start;
	}
	return latest.mode || latest.permissionPolicy ? latest : null;
}

const cache = new Map<
	string,
	{ version: string; tail: Buffer; mode: RecordedSettings | null }
>();

function revision(s: Stats): string {
	return `${s.dev}:${s.ino}:${s.size}:${s.mtimeMs}:${s.ctimeMs}`;
}

async function tailFingerprint(
	file: FileHandle,
	size: number,
): Promise<Buffer> {
	const len = Math.min(size, 512);
	if (len <= 0) return Buffer.alloc(0);
	const buf = Buffer.allocUnsafe(len);
	const { bytesRead } = await file.read(buf, 0, len, size - len);
	return bytesRead === len ? buf : buf.subarray(0, bytesRead);
}

export async function readRecordedSettings(
	harness: string,
	path: string,
	sessionId: string,
): Promise<RecordedSettings | null> {
	if (harness !== "claude" && harness !== "codex") return null;
	const key = JSON.stringify([harness, path, sessionId]);
	const file = await open(path, "r");
	try {
		const before = await file.stat();
		if (!before.isFile()) return null;
		const version = revision(before);
		const tail = await tailFingerprint(file, before.size);
		const hit = cache.get(key);
		if (hit?.version === version && hit.tail.equals(tail)) return hit.mode;
		const mode = await latestMode(file, harness, before.size, sessionId);
		const after = await file.stat();
		if (revision(after) === version) {
			cache.delete(key);
			if (cache.size === CACHE_SIZE) cache.delete(cache.keys().next().value!);
			cache.set(key, { version, tail, mode });
		} else if (after.size <= before.size) {
			return null;
		}
		return mode;
	} finally {
		await file.close();
	}
}

export async function readRecordedMode(
	harness: string,
	path: string,
	sessionId: string,
) {
	return (await readRecordedSettings(harness, path, sessionId))?.mode ?? null;
}
