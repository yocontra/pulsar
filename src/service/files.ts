import { createHash } from "node:crypto";
import { constants } from "node:fs";
import {
	lstat,
	open,
	readdir,
	readFile,
	realpath,
	stat,
} from "node:fs/promises";
import { basename, join, relative, sep } from "node:path";
import { insideRepo } from "../changes/read.ts";
import { runGit } from "../git-write.ts";
import type {
	FileContent,
	FileEntry,
	FileHit,
	FileSearch,
	FileTree,
	FileWriteParams,
	FileWriteResult,
} from "../http/wire.ts";
import { fail } from "../rpc.ts";
import { sniffImage } from "../transcripts/tailer.ts";
import { writeFileAtomic } from "../util.ts";
import type { Principal } from "./caller.ts";
import { type RemoteAttachments, splitAddress } from "./pool.ts";
import { defined } from "./util.ts";

export const FILES_MAX = 50;
const CACHE_MS = 10_000;
export const MAX_PATHS = 200_000;

interface Listing {
	at: number;
	items: FileHit[];
	lead: string;
	truncated: boolean;
}

type Listed =
	| {
			ok: true;
			base: string;
			items: FileHit[];
			lead: string;
			truncated: boolean;
	  }
	| { ok: false; reason: "not_git" | "unavailable" };

type Workspace = { cwd: string | null };

async function workspaceFolder(
	cwd: string | null,
): Promise<
	| { ok: true; base: string }
	| { ok: false; reason: "no_cwd" | "workspace_missing" | "unavailable" }
> {
	if (!cwd) return { ok: false, reason: "no_cwd" };
	try {
		const base = await realpath(cwd);
		return (await stat(base)).isDirectory()
			? { ok: true, base }
			: { ok: false, reason: "workspace_missing" };
	} catch (e) {
		const code = (e as NodeJS.ErrnoException).code;
		return {
			ok: false,
			reason:
				code === "ENOENT" || code === "ENOTDIR"
					? "workspace_missing"
					: "unavailable",
		};
	}
}

export class Files {
	remote: RemoteAttachments | null = null;
	private readonly lookup: (
		agentId: string,
	) => Workspace | undefined | Promise<Workspace | undefined>;
	private cache = new Map<string, Listing>();
	private readonly now: () => number;

	private readonly git: typeof runGit;

	constructor(
		lookup: (
			agentId: string,
		) => Workspace | undefined | Promise<Workspace | undefined>,
		now: () => number = Date.now,
		git: typeof runGit = runGit,
	) {
		this.lookup = lookup;
		this.now = now;
		this.git = git;
	}

	async search(
		agentId: string,
		q: string,
		as?: Principal,
	): Promise<FileSearch> {
		const agent = await this.lookup(agentId);
		if (!agent) {
			if (this.remote && splitAddress(agentId))
				return this.remote.files(agentId, q, as);
			fail("not_found", `no agent ${agentId}`);
		}
		const folder = await workspaceFolder(agent.cwd);
		if (!folder.ok)
			return {
				agent: agentId,
				available: false,
				reason: folder.reason,
				items: [],
			};
		const listed = await this.list(folder.base);
		if (!listed.ok)
			return {
				agent: agentId,
				available: false,
				reason: listed.reason,
				items: [],
			};
		const ranked = rankFiles(listed.items, q).slice(0, FILES_MAX * 2);
		const safe = await Promise.all(
			ranked.map(async (h) =>
				(await staysIn(listed.base, h.path)) ? h : null,
			),
		);
		return {
			agent: agentId,
			available: true,
			items: safe.filter((h): h is FileHit => h !== null).slice(0, FILES_MAX),
			...(listed.truncated ? { truncated: true } : {}),
		};
	}

	async tree(agentId: string, path: string, as?: Principal): Promise<FileTree> {
		const agent = await this.lookup(agentId);
		if (!agent) {
			if (this.remote && splitAddress(agentId))
				return this.remote.tree(agentId, path, as);
			fail("not_found", `no agent ${agentId}`);
		}
		const none = (reason: string): FileTree => ({
			agent: agentId,
			path,
			available: false,
			reason,
			entries: [],
		});
		const folder = await workspaceFolder(agent.cwd);
		if (!folder.ok) return none(folder.reason);
		const dir = cleanPath(path, true);
		if (dir === null) return none("not_found");
		const { base } = folder;
		const listed = await this.list(base);
		let entries: FileEntry[] | null = null;
		if (
			listed.ok &&
			(dir === "" ||
				listed.items.some((h) => h.kind === "dir" && h.path === dir))
		) {
			const lead = dir ? `${dir}/` : "";
			const kids = listed.items.filter(
				(h) =>
					h.path.startsWith(lead) &&
					!h.path.slice(lead.length).includes("/") &&
					!isGitPath(h.path),
			);
			const safe = await Promise.all(
				kids.map(async (h) => ((await staysIn(base, h.path)) ? h : null)),
			);
			entries = safe
				.filter((h): h is FileHit => h !== null)
				.map((h) => ({
					name: h.path.slice(lead.length),
					path: h.path,
					kind: h.kind,
				}));
		} else entries = await readFolder(base, dir);
		if (entries === null) return none("not_found");
		entries.sort(
			(a, b) =>
				(a.kind === b.kind ? 0 : a.kind === "dir" ? -1 : 1) ||
				a.name.localeCompare(b.name),
		);
		return {
			agent: agentId,
			path: dir,
			available: true,
			entries: entries.slice(0, TREE_MAX),
			...(entries.length > TREE_MAX ? { truncated: true } : {}),
		};
	}

	async read(
		agentId: string,
		path: string,
		as?: Principal,
		reveal = false,
	): Promise<FileContent> {
		const agent = await this.lookup(agentId);
		if (!agent) {
			if (this.remote && splitAddress(agentId))
				return this.remote.read(agentId, path, as, reveal);
			fail("not_found", `no agent ${agentId}`);
		}
		const opened = await this.openFile(agent, path);
		if (!opened.ok)
			return {
				agent: agentId,
				path,
				available: false,
				reason: opened.reason,
			};
		const { file, size, rel } = opened;
		const listed = await this.list(opened.base);
		const out: FileContent = {
			agent: agentId,
			path: rel,
			available: true,
			size,
			repoPath: listed.ok ? listed.lead + rel : null,
		};
		if (!reveal && (looksSecret(rel) || looksSecret(file)))
			return { ...out, kind: "sensitive" };
		const head = await readHead(file, Math.min(size, TEXT_MAX));
		const media = viewerMediaType(head, rel);
		if (media) {
			const kind = mediaKind(media);
			const limit = mediaLimit(kind);
			return size > limit
				? { ...out, kind: "too_large", mediaType: media }
				: {
						...out,
						kind,
						mediaType: media,
					};
		}
		if (head.subarray(0, 8000).includes(0)) return { ...out, kind: "binary" };
		const truncated = size > TEXT_MAX;
		let text: string;
		try {
			text = new TextDecoder("utf-8", { fatal: !truncated }).decode(head);
		} catch {
			return { ...out, kind: "binary" };
		}
		return {
			...out,
			kind: "text",
			text,
			...(truncated
				? { truncated }
				: { hash: createHash("sha256").update(head).digest("hex") }),
		};
	}

	async write(
		agentId: string,
		params: FileWriteParams,
	): Promise<FileWriteResult> {
		const agent = await this.lookup(agentId);
		if (!agent) fail("not_found", `no agent ${agentId}`);
		const p = fileWriteParams(params);
		const opened = await this.openFile(agent, p.path);
		if (!opened.ok) {
			if (opened.reason === "refused")
				fail("forbidden", "Cannot edit files in .git.");
			if (opened.reason === "no_cwd" || opened.reason === "workspace_missing")
				fail("bad_request", "Agent has no active workspace.");
			if (opened.reason === "not_found")
				fail("not_found", `File not found: ${p.path}`);
			fail("bad_request", `Cannot edit path: ${opened.reason}`);
		}
		if (looksSecret(opened.rel) || looksSecret(opened.file))
			fail("forbidden", "Editing secret files from the app is disabled.");
		const [disk, st] = await Promise.all([
			readFile(opened.file),
			stat(opened.file),
		]);
		const currentHash = createHash("sha256").update(disk).digest("hex");
		if (!p.force && p.expectedHash && p.expectedHash !== currentHash)
			fail("conflict", "File changed on disk since you opened it.");
		// The reader drops the byte order mark, so the editor never sends it back.
		const mark =
			disk.subarray(0, 3).equals(BOM) && !p.content.startsWith("\ufeff");
		const buf = Buffer.from(mark ? `\ufeff${p.content}` : p.content, "utf8");
		const nextHash = createHash("sha256").update(buf).digest("hex");
		const mode = st.mode & 0o777;
		await writeFileAtomic(opened.file, buf, { mode });
		this.cache.delete(opened.base);
		return {
			path: opened.rel,
			size: buf.length,
			hash: nextHash,
			savedAt: this.now(),
		};
	}

	async image(
		agentId: string,
		path: string,
		as?: Principal,
	): Promise<{ mediaType: string; data: Buffer }> {
		const agent = await this.lookup(agentId);
		if (!agent) {
			if (this.remote && splitAddress(agentId))
				return this.remote.image(agentId, path, as);
			fail("not_found", `no agent ${agentId}`);
		}
		const opened = await this.openFile(agent, path);
		if (!opened.ok) fail("not_found", "no such file");
		if (opened.size > PDF_MAX) fail("too_large", "the file is too large");
		const data = await readHead(opened.file, opened.size);
		const mediaType = viewerMediaType(data, opened.rel);
		if (!mediaType) fail("unsupported_media", "unsupported preview format");
		if (opened.size > mediaLimit(mediaKind(mediaType)))
			fail("too_large", "the file is too large");
		return { mediaType, data };
	}

	async media(
		agentId: string,
		path: string,
		as?: Principal,
		opts: { download?: boolean } = {},
	): Promise<
		| {
				kind: "local";
				file: string;
				size: number;
				mediaType: string;
				name: string;
		  }
		| { kind: "buffer"; data: Buffer; mediaType: string; name: string }
	> {
		const agent = await this.lookup(agentId);
		if (!agent) {
			if (this.remote && splitAddress(agentId)) {
				const remote = await this.remote.image(agentId, path, as);
				return {
					kind: "buffer",
					data: remote.data,
					mediaType: remote.mediaType,
					name: basename(path) || "file",
				};
			}
			fail("not_found", `no agent ${agentId}`);
		}
		const opened = await this.openFile(agent, path);
		if (!opened.ok) fail("not_found", "no such file");
		if (looksSecret(opened.rel) || looksSecret(opened.file))
			fail("forbidden", "Downloading secret files is disabled.");
		const head = await readHead(opened.file, Math.min(opened.size, 64 * 1024));
		const detected = viewerMediaType(head, opened.rel);
		if (!detected && !opts.download)
			fail("unsupported_media", "unsupported preview format");
		const mediaType = detected ?? "application/octet-stream";
		const max = opts.download ? MEDIA_MAX : mediaLimit(mediaKind(mediaType));
		if (opened.size > max)
			fail("too_large", `the file is over ${Math.round(max / 1024 / 1024)} MB`);
		return {
			kind: "local",
			file: opened.file,
			size: opened.size,
			mediaType,
			name: basename(opened.rel) || "file",
		};
	}

	private async openFile(
		agent: Workspace,
		path: string,
	): Promise<
		| { ok: true; file: string; size: number; rel: string; base: string }
		| { ok: false; reason: string }
	> {
		const folder = await workspaceFolder(agent.cwd);
		if (!folder.ok) return folder;
		const rel = cleanPath(path, false);
		if (rel === null) return { ok: false, reason: "not_found" };
		if (isGitPath(rel)) return { ok: false, reason: "refused" };
		try {
			const { base } = folder;
			const abs = await insideRepo(base, rel);
			if (!abs) return { ok: false, reason: "not_found" };
			const real = await realpath(abs);
			if (!real.startsWith(base + sep))
				return { ok: false, reason: "not_found" };
			if (isGitPath(relative(base, real).split(sep).join("/")))
				return { ok: false, reason: "refused" };
			const st = await stat(real);
			if (!st.isFile()) return { ok: false, reason: "not_file" };
			return { ok: true, file: real, size: st.size, rel, base };
		} catch {
			return { ok: false, reason: "not_found" };
		}
	}

	private async list(base: string): Promise<Listed> {
		const hit = this.cache.get(base);
		if (hit && this.now() - hit.at < CACHE_MS)
			return {
				ok: true,
				base,
				items: hit.items,
				lead: hit.lead,
				truncated: hit.truncated,
			};
		const r = await this.git(
			base,
			["ls-files", "-z", "--cached", "--others", "--exclude-standard"],
			{ mode: "read", lane: "user" },
		);
		if (!r.ok)
			return {
				ok: false,
				reason: r.code === "not_a_worktree" ? "not_git" : "unavailable",
			};
		const prefix = relative(r.root, base);
		if (prefix.startsWith("..")) return { ok: false, reason: "not_git" };
		const lead = prefix ? `${prefix.split(sep).join("/")}/` : "";
		const files = new Set<string>();
		const dirs = new Set<string>();
		let truncated = false;
		for (const raw of r.stdout.split("\0")) {
			if (files.size >= MAX_PATHS) {
				truncated = true;
				break;
			}
			if (!raw?.startsWith(lead)) continue;
			const p = raw.slice(lead.length);
			// biome-ignore lint/suspicious/noControlCharactersInRegex: refusing them is the point
			if (!p || /[\u0000-\u001f\u007f]/.test(p)) continue;
			const segs = p.split("/");
			if (segs.some((s) => s === "" || s === "." || s === "..")) continue;
			files.add(p);
			for (let i = 1; i < segs.length; i++)
				dirs.add(segs.slice(0, i).join("/"));
		}
		const items: FileHit[] = [
			...[...dirs].map((path) => ({ path, kind: "dir" as const })),
			...[...files].map((path) => ({ path, kind: "file" as const })),
		];
		this.cache.set(base, { at: this.now(), items, lead, truncated });
		if (this.cache.size > 8)
			this.cache.delete(this.cache.keys().next().value as string);
		return { ok: true, base, items, lead, truncated };
	}
}

async function staysIn(base: string, path: string): Promise<boolean> {
	const abs = await insideRepo(base, path);
	if (!abs) return false;
	try {
		if (!(await lstat(abs)).isSymbolicLink()) return true;
		const real = await realpath(abs);
		const root = await realpath(base);
		return real === root || real.startsWith(root + sep);
	} catch {
		return false;
	}
}

export function looksSecret(path: string): boolean {
	const name = (path.split(/[/\\]/).pop() ?? "").toLowerCase();
	if (/\.(example|sample|template|dist|pub)$/.test(name)) return false;
	return (
		/^\.env(\..+)?$/.test(name) ||
		/\.(pem|key|p12|pfx|jks|keystore|ppk)$/.test(name) ||
		/^id_(rsa|dsa|ecdsa|ed25519)/.test(name) ||
		/^(\.npmrc|\.pypirc|\.netrc|\.pgpass|\.git-credentials|\.htpasswd)$/.test(
			name,
		) ||
		/^credentials/.test(name)
	);
}

export const TREE_MAX = 2000;
export const TEXT_MAX = 1024 * 1024;
const BOM = Buffer.from([0xef, 0xbb, 0xbf]);
export const IMAGE_MAX = 10 * 1024 * 1024;
export const PDF_MAX = 32 * 1024 * 1024;
export const MEDIA_MAX = 100 * 1024 * 1024;

const ALLOWED_WRITE_KEYS = new Set([
	"path",
	"content",
	"expectedHash",
	"force",
]);

export function fileWriteParams(v: unknown): FileWriteParams {
	if (!v || typeof v !== "object" || Array.isArray(v))
		fail("bad_request", "file write: expected an object");
	const o = v as Record<string, unknown>;
	for (const k of Object.keys(o))
		if (!ALLOWED_WRITE_KEYS.has(k))
			fail("bad_request", `file write: unknown field ${k}`);
	if (typeof o.path !== "string" || cleanPath(o.path, false) === null)
		fail("bad_request", "path: invalid file path");
	if (typeof o.content !== "string")
		fail("bad_request", "content: expected text");
	if (o.content.includes("\0"))
		fail("bad_request", "content: NUL bytes are not allowed");
	if (Buffer.byteLength(o.content, "utf8") > TEXT_MAX)
		fail("too_large", "content: exceeds 1 MB edit limit");
	if (
		o.expectedHash !== undefined &&
		(typeof o.expectedHash !== "string" ||
			!/^[a-f0-9]{64}$/i.test(o.expectedHash))
	)
		fail("bad_request", "expectedHash: expected SHA-256 hex");
	if (o.force !== undefined && typeof o.force !== "boolean")
		fail("bad_request", "force: expected true or false");
	return {
		path: o.path,
		content: o.content,
		...defined({ expectedHash: o.expectedHash, force: o.force }),
	};
}

function cleanPath(path: string, folder: boolean): string | null {
	const p = path.replace(/\/+$/, "");
	if (!p) return folder ? "" : null;
	if (p.length > 4096 || p.startsWith("/")) return null;
	// biome-ignore lint/suspicious/noControlCharactersInRegex: refusing them is the point
	if (/[\u0000-\u001f\u007f]/.test(p)) return null;
	const segs = p.split("/");
	if (segs.some((s) => s === "" || s === "." || s === "..")) return null;
	return p;
}

const isGitPath = (p: string) =>
	p.toLowerCase().split(/[/\\]/).includes(".git");

async function readFolder(
	base: string,
	dir: string,
): Promise<FileEntry[] | null> {
	if (isGitPath(dir)) return null;
	try {
		const abs = dir ? await insideRepo(base, dir) : base;
		if (!abs) return null;
		const real = await realpath(abs);
		if (real !== base && !real.startsWith(base + sep)) return null;
		if (isGitPath(relative(base, real))) return null;
		const out: FileEntry[] = [];
		for (const d of await readdir(real, { withFileTypes: true })) {
			if (out.length > TREE_MAX) break;
			if (d.name.toLowerCase() === ".git") continue;
			// biome-ignore lint/suspicious/noControlCharactersInRegex: refusing them is the point
			if (/[\u0000-\u001f\u007f/]/.test(d.name)) continue;
			const path = dir ? `${dir}/${d.name}` : d.name;
			let isDir = d.isDirectory();
			if (d.isSymbolicLink()) {
				try {
					const to = await realpath(join(real, d.name));
					if (!to.startsWith(base + sep) || isGitPath(relative(base, to)))
						continue;
					isDir = (await stat(to)).isDirectory();
				} catch {
					continue;
				}
			} else if (!isDir && !d.isFile()) continue;
			out.push({ name: d.name, path, kind: isDir ? "dir" : "file" });
		}
		return out;
	} catch {
		return null;
	}
}

async function readHead(file: string, n: number): Promise<Buffer> {
	const fh = await open(file, constants.O_RDONLY | constants.O_NOFOLLOW);
	try {
		const buf = Buffer.alloc(n);
		let got = 0;
		while (got < n) {
			const { bytesRead } = await fh.read(buf, got, n - got, got);
			if (!bytesRead) break;
			got += bytesRead;
		}
		return buf.subarray(0, got);
	} finally {
		await fh.close();
	}
}

export function rankFiles(items: FileHit[], q: string): FileHit[] {
	const words = q.toLowerCase().trim().split(/\s+/).filter(Boolean);
	if (!words.length)
		return [...items]
			.sort(
				(a, b) =>
					depth(a.path) - depth(b.path) ||
					(a.kind === b.kind ? 0 : a.kind === "dir" ? -1 : 1) ||
					a.path.localeCompare(b.path),
			)
			.slice(0, FILES_MAX * 2);
	const scored: { h: FileHit; s: number }[] = [];
	for (const h of items) {
		let total = 0;
		for (const w of words) {
			const s = scoreWord(h.path, w);
			if (s === null) {
				total = -1;
				break;
			}
			total += s;
		}
		if (total >= 0) scored.push({ h, s: total - h.path.length * 0.01 });
	}
	scored.sort((a, b) => b.s - a.s || a.h.path.localeCompare(b.h.path));
	return scored.map((x) => x.h);
}

const depth = (p: string) => p.split("/").length;

function scoreWord(path: string, w: string): number | null {
	const lower = path.toLowerCase();
	const slash = lower.lastIndexOf("/");
	const name = lower.slice(slash + 1);
	if (name === w) return 100;
	if (name.startsWith(w)) return 80;
	if (name.includes(w)) return 60;
	if (lower.includes(w)) return 40;
	let at = -1;
	let gaps = 0;
	for (const ch of w) {
		const next = lower.indexOf(ch, at + 1);
		if (next < 0) return null;
		if (at >= 0) gaps += next - at - 1;
		at = next;
	}
	return Math.max(1, 20 - gaps * 0.5);
}

type PreviewKind = "image" | "video" | "audio" | "pdf";

function mediaKind(mediaType: string): PreviewKind {
	if (mediaType === "application/pdf") return "pdf";
	if (mediaType.startsWith("video/")) return "video";
	if (mediaType.startsWith("audio/")) return "audio";
	return "image";
}

function mediaLimit(kind: PreviewKind): number {
	if (kind === "pdf") return PDF_MAX;
	if (kind === "video" || kind === "audio") return MEDIA_MAX;
	return IMAGE_MAX;
}

function extOf(relPath: string): string {
	const name = (relPath.split(/[/\\]/).pop() ?? "").toLowerCase();
	const dot = name.lastIndexOf(".");
	return dot >= 0 ? name.slice(dot + 1) : "";
}

function hasFtyp(data: Buffer): boolean {
	return data.length >= 12 && data.subarray(4, 8).toString("latin1") === "ftyp";
}

export function viewerMediaType(data: Buffer, relPath = ""): string | null {
	if (/^%PDF-(?:1\.[0-7]|2\.0)\s/.test(data.subarray(0, 10).toString("latin1")))
		return "application/pdf";
	const img = sniffImage(data);
	if (img) return img;
	const ext = extOf(relPath);
	// Additional images
	if (hasFtyp(data)) {
		const brand = data.subarray(8, 12).toString("latin1");
		if (brand === "avif" || brand === "avis" || ext === "avif")
			return "image/avif";
		if (ext === "m4a" || brand === "M4A ") return "audio/mp4";
		if (ext === "mov" || brand === "qt  ") return "video/quicktime";
		if (
			ext === "mp4" ||
			ext === "m4v" ||
			/^isom|iso2|mp41|mp42|avc1/.test(brand)
		)
			return "video/mp4";
	}
	if (data.length >= 2 && data[0] === 0x42 && data[1] === 0x4d && ext === "bmp")
		return "image/bmp";
	if (
		data.length >= 4 &&
		data[0] === 0 &&
		data[1] === 0 &&
		data[2] === 1 &&
		data[3] === 0 &&
		ext === "ico"
	)
		return "image/x-icon";
	if (ext === "svg") {
		const head = data.subarray(0, 1024).toString("utf8").trimStart();
		if (/^(<\?xml[^>]*>\s*)?(<!--[\s\S]*?-->\s*)*<svg[\s>]/i.test(head))
			return "image/svg+xml";
	}
	// WebM (EBML header)
	if (
		data.length >= 4 &&
		data[0] === 0x1a &&
		data[1] === 0x45 &&
		data[2] === 0xdf &&
		data[3] === 0xa3 &&
		ext === "webm"
	)
		return "video/webm";
	// Ogg container
	if (data.length >= 4 && data.subarray(0, 4).toString("latin1") === "OggS") {
		if (ext === "ogv") return "video/ogg";
		if (ext === "ogg" || ext === "opus" || ext === "oga") return "audio/ogg";
	}
	// WAV
	if (
		data.length >= 12 &&
		data.subarray(0, 4).toString("latin1") === "RIFF" &&
		data.subarray(8, 12).toString("latin1") === "WAVE"
	)
		return "audio/wav";
	// FLAC
	if (data.length >= 4 && data.subarray(0, 4).toString("latin1") === "fLaC")
		return "audio/flac";
	// MP3 (ID3 tag or MPEG sync frame)
	if (
		ext === "mp3" &&
		data.length >= 3 &&
		(data.subarray(0, 3).toString("latin1") === "ID3" ||
			(data[0] === 0xff && (data[1]! & 0xe0) === 0xe0))
	)
		return "audio/mpeg";
	// AAC (ADTS sync word)
	if (
		ext === "aac" &&
		data.length >= 2 &&
		data[0] === 0xff &&
		(data[1]! & 0xf6) === 0xf0
	)
		return "audio/aac";
	return null;
}
