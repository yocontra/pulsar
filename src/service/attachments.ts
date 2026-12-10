import { createHash, type Hash, randomBytes } from "node:crypto";
import { constants } from "node:fs";
import {
	type FileHandle,
	mkdir,
	open,
	readdir,
	rename,
	rmdir,
	stat,
	unlink,
} from "node:fs/promises";
import { join } from "node:path";
import { attachedLine } from "../attached-text.ts";
import type {
	AttachmentFileSpec,
	AttachmentManifest,
	AttachmentProgress,
	AttachmentSaved,
	AttachmentUpload,
} from "../http/wire.ts";
import { fail, RpcError } from "../rpc.ts";
import { sniffImage } from "../transcripts/tailer.ts";
import type { UploadedImage } from "../upload-images.ts";
import { validImageRefs } from "../upload-images.ts";
import type { ActingHandler } from "./acting.ts";
import type { Principal } from "./caller.ts";
import {
	isLocalSubagentId,
	type RemoteAttachments,
	splitAddress,
} from "./pool.ts";

export const ATTACH_LIMITS = {
	files: 10,
	imageBytes: 10 * 1024 * 1024,
	fileBytes: 25 * 1024 * 1024,
	chunkBytes: 1024 * 1024,
	keepMs: 7 * 24 * 60 * 60 * 1000,
	uploadMs: 15 * 60 * 1000,
	nameChars: 120,
} as const;

export function safeName(name: string): string {
	const base = name.split(/[/\\]/).pop() ?? "";
	const clean = base
		// biome-ignore lint/suspicious/noControlCharactersInRegex: stripping them is the point
		.replace(/[\u0000-\u001f\u007f]/g, "")
		.replace(/[^\p{L}\p{N}._\- ()+@,=]/gu, "_")
		.replace(/\s+/g, " ")
		.replace(/^[.\s]+/, "")
		.trim();
	if (!clean) return "file";
	if (
		clean.length <= ATTACH_LIMITS.nameChars &&
		Buffer.byteLength(clean) <= 220
	)
		return clean;
	// Keep the extension when shortening.
	const dot = clean.lastIndexOf(".");
	const ext = dot > 0 && clean.length - dot <= 12 ? clean.slice(dot) : "";
	let stem = "";
	for (const char of ext ? clean.slice(0, -ext.length) : clean) {
		if (
			stem.length + char.length + ext.length > ATTACH_LIMITS.nameChars ||
			Buffer.byteLength(stem + char + ext) > 220
		)
			break;
		stem += char;
	}
	return stem + ext;
}

const TYPE_RE =
	/^[a-z0-9][a-z0-9!#$&^_.+-]{0,63}\/[a-z0-9][a-z0-9!#$&^_.+-]{0,63}$/;

/** Checks an `attachments.upload` manifest; throws `bad_request` / `too_large`. */
export function parseManifest(params: unknown): AttachmentManifest {
	const p = params as Partial<AttachmentManifest> | null;
	if (!p || typeof p !== "object" || Array.isArray(p))
		fail("bad_request", "attachments: a manifest is required");
	if (typeof p.nonce !== "string" || !/^[A-Za-z0-9_-]{16,64}$/.test(p.nonce))
		fail("bad_request", "attachments: nonce");
	if (!Array.isArray(p.files) || p.files.length === 0)
		fail("bad_request", "attachments: no files");
	if (p.files.length > ATTACH_LIMITS.files)
		fail(
			"too_large",
			`You can attach up to ${ATTACH_LIMITS.files} files per message.`,
		);
	const files = p.files.map((f: Partial<AttachmentFileSpec>) => {
		if (!f || typeof f !== "object") fail("bad_request", "attachments: file");
		const name = typeof f.name === "string" ? f.name.slice(0, 1000) : "";
		const type =
			typeof f.type === "string" && TYPE_RE.test(f.type.toLowerCase())
				? f.type.toLowerCase()
				: "";
		const size = f.size;
		if (typeof size !== "number" || !Number.isInteger(size) || size < 0)
			fail("bad_request", "attachments: size");
		if (size === 0)
			fail("bad_request", `'${safeName(name)}' is empty or could not be read.`);
		const limit = type.startsWith("image/")
			? ATTACH_LIMITS.imageBytes
			: ATTACH_LIMITS.fileBytes;
		if (size > limit) throw tooLarge(name, type.startsWith("image/"));
		if (typeof f.sha256 !== "string" || !/^[0-9a-f]{64}$/.test(f.sha256))
			fail("bad_request", "attachments: sha256");
		return { name, type, size, sha256: f.sha256 };
	});
	if (
		p.forwardTo !== undefined &&
		(typeof p.forwardTo !== "string" ||
			p.forwardTo.length > 300 ||
			!isLocalSubagentId(p.forwardTo))
	)
		fail("bad_request", "attachments: invalid forwarding child");
	return {
		nonce: p.nonce,
		files,
		...(p.forwardTo && { forwardTo: p.forwardTo }),
	};
}

function tooLarge(name: string, image: boolean): RpcError {
	const mb = (image ? ATTACH_LIMITS.imageBytes : ATTACH_LIMITS.fileBytes) >> 20;
	return new RpcError(
		"too_large",
		`'${safeName(name)}' is too large to attach (${image ? "images" : "files"} up to ${mb} MB).`,
	);
}

interface UploadFile {
	spec: AttachmentFileSpec;
	id: string;
	path: string;
	received: number;
	hash: Hash | null;
	handle: FileHandle | null;
	/** Sniffed from the first bytes. */
	image: string | null;
	header: Buffer;
	saved: AttachmentSaved | null;
	/** One write at a time per file. */
	busy: boolean;
}

interface Upload {
	id: string;
	forwardScope?: string;
	agent: string;
	login: string;
	expiresAt: number;
	files: UploadFile[];
}

export interface AttachmentsOptions {
	forwardScope?: (
		parent: string,
		child: string,
		expectedSession?: string | null,
	) => Promise<string | undefined>;
	uploaded?: (
		ids: string[],
		login: string,
		scope: string,
	) => UploadedImage[] | null;
	imageDelivery?: (agent: string) => AttachmentSaved["imageDelivery"];
	rememberImage?: (
		id: string,
		login: string,
		agent: string,
		image: UploadedImage,
	) => void;
	/** The root folder (default `<state>/attachments`). */
	dir: () => string;
	/** True when the id is an agent of this machine. */
	isLocal: (agentId: string) => boolean;
	machineId?: () => string;
	now?: () => number;
}

/** A folder name for an agent id (ids hold `:` and other characters). */
const agentFolder = (id: string) =>
	id.replace(/[^A-Za-z0-9_.-]/g, "_").slice(0, 200);

const randomId = (bytes: number) => randomBytes(bytes).toString("base64url");

export class Attachments {
	/** Agents of other machines: bytes go through their home node. */
	remote: RemoteAttachments | null = null;
	private uploads = new Map<string, Upload>();
	private readonly o: AttachmentsOptions;
	private readonly now: () => number;

	constructor(o: AttachmentsOptions) {
		this.o = o;
		this.now = o.now ?? Date.now;
	}

	/** The `attachments.upload` acting handler: opens an upload for a checked manifest. */
	readonly handler: ActingHandler = async ({ user, agent, params }) => {
		if (!agent) fail("bad_request", "attachments: agent required");
		const manifest = parseManifest(params);
		const scope =
			manifest.forwardTo &&
			(await this.o.forwardScope?.(agent, manifest.forwardTo));
		if (manifest.forwardTo && !scope)
			fail("not_found", "Attachment forwarding is unavailable for this child");
		return this.open(user.login, agent, manifest, scope);
	};

	private async open(
		login: string,
		agent: string,
		manifest: AttachmentManifest,
		scope?: string,
	): Promise<AttachmentUpload> {
		await this.expire();
		const root = this.o.dir();
		const dir = join(root, agentFolder(agent));
		await mkdir(root, { recursive: true, mode: 0o700 });
		await mkdir(dir, { recursive: true, mode: 0o700 });
		const upload: Upload = {
			id: randomId(18),
			forwardScope: scope,
			agent,
			login,
			expiresAt: this.now() + ATTACH_LIMITS.uploadMs,
			files: manifest.files.map((spec) => {
				const id = randomId(18);
				return {
					id,
					spec,
					path: join(dir, `up_${id}-${safeName(spec.name)}`),
					received: 0,
					hash: null,
					handle: null,
					image: null,
					header: Buffer.alloc(0),
					saved: null,
					busy: false,
				};
			}),
		};
		this.uploads.set(upload.id, upload);
		return {
			upload: upload.id,
			resumable: true,
			expiresAt: upload.expiresAt,
			files: upload.files.map((f, index) => ({
				index,
				name: safeName(f.spec.name),
			})),
		};
	}

	private async uploadFile(
		login: string,
		agent: string,
		uploadId: string,
		index: number,
	) {
		const upload = this.uploads.get(uploadId);
		if (!upload || upload.login !== login || upload.agent !== agent)
			fail("not_found", "no such upload");
		if (upload.expiresAt <= this.now()) {
			if (!upload.files.some((file) => file.busy)) await this.drop(upload);
			fail("gone", "the upload expired; attach the files again");
		}
		const file = Number.isInteger(index) ? upload.files[index] : undefined;
		if (!file) fail("not_found", "no such file in the upload");
		return { upload, file };
	}

	/** Reports only bytes the home has accepted under this signed grant. */
	async localProgress(
		login: string,
		agent: string,
		uploadId: string,
		index: number,
	): Promise<AttachmentProgress> {
		const { file } = await this.uploadFile(login, agent, uploadId, index);
		if (file.busy) fail("conflict", "that file is being written");
		return { received: file.received, file: file.saved };
	}

	/** Writes one chunk and returns its confirmed offset or the saved file. */
	async write(
		login: string,
		agent: string,
		uploadId: string,
		index: number,
		offset: number,
		data: Uint8Array,
		resume = false,
	): Promise<AttachmentProgress> {
		const { upload, file: f } = await this.uploadFile(
			login,
			agent,
			uploadId,
			index,
		);
		if (f.busy) fail("conflict", "that file is being written");
		if (f.saved) {
			// A retry of a file already saved (its answer was lost): the saved
			// file, checked against the signed hash already.
			if (
				(!resume && offset === 0) ||
				(offset === f.spec.size && data.length === 0)
			)
				return { received: f.received, file: f.saved };
			fail("bad_request", "that file is complete");
		}
		f.busy = true;
		try {
			if (!resume && offset === 0 && f.received > 0) await this.reset(f);
			if (offset !== f.received)
				fail(
					resume ? "conflict" : "bad_request",
					`expected offset ${f.received}, got ${offset}`,
				);
			if (f.received + data.length > f.spec.size)
				throw tooLarge(f.spec.name, !!f.image);
			if (!f.handle) {
				f.handle = await open(`${f.path}.part`, "w", 0o600);
				f.hash = createHash("sha256");
			}
			if (data.length) {
				const header =
					f.header.length < 12
						? Buffer.concat([f.header, data.subarray(0, 12 - f.header.length)])
						: f.header;
				const image = f.image ?? sniffImage(header);
				if (image && f.spec.size > ATTACH_LIMITS.imageBytes) {
					await this.reset(f);
					throw tooLarge(f.spec.name, true);
				}
				for (let written = 0; written < data.length; ) {
					const result = await f.handle.write(
						data,
						written,
						data.length - written,
						f.received + written,
					);
					if (!result.bytesWritten)
						throw new Error("Could not write attachment bytes");
					written += result.bytesWritten;
				}
				f.header = header;
				f.image = image;
				f.hash!.update(data);
				f.received += data.length;
				// A slow link keeps its upload open while bytes still arrive.
				upload.expiresAt = this.now() + ATTACH_LIMITS.uploadMs;
			}
			if (f.received < f.spec.size) return { received: f.received, file: null };
			const digest = f.hash!.digest("hex");
			try {
				await f.handle.close();
			} catch (error) {
				await this.reset(f);
				throw error;
			}
			f.handle = null;
			f.hash = null;
			if (digest !== f.spec.sha256) {
				await this.reset(f);
				fail(
					"bad_request",
					`'${safeName(f.spec.name)}' changed in transit; attach it again`,
				);
			}
			const imageRef =
				!upload.forwardScope && f.image && this.o.rememberImage
					? f.id
					: undefined;
			const forwardRef =
				upload.forwardScope && this.o.rememberImage ? f.id : undefined;
			const pdf = /^%PDF-(1\.[0-7]|2\.0)\s/.test(f.header.toString("latin1"));
			const type = pdf ? "application/pdf" : savedType(f.spec.type, f.image);
			try {
				await rename(`${f.path}.part`, f.path);
				try {
					const ref = imageRef ?? forwardRef ?? (pdf ? f.id : undefined);
					const scope =
						upload.forwardScope ?? (imageRef ? agent : `preview:${agent}`);
					if (ref && this.o.rememberImage)
						this.o.rememberImage(ref, login, scope, {
							path: f.path,
							mimeType: type,
							size: f.spec.size,
							sha256: digest,
							expiresAt: this.now() + ATTACH_LIMITS.keepMs,
						});
				} catch (error) {
					await unlink(f.path);
					throw error;
				}
			} catch (error) {
				await this.reset(f);
				throw error;
			}
			f.saved = {
				...(forwardRef && { forwardRef }),
				...(imageRef && {
					imageRef,
					imageDelivery: this.o.imageDelivery?.(agent),
				}),
				name: safeName(f.spec.name),
				type,
				size: f.spec.size,
				path: f.path,
			};
			// Kept until it expires, so a retry whose answer was lost finds the file.
			return { received: f.received, file: f.saved };
		} finally {
			f.busy = false;
		}
	}

	/** Resolve only the verified receipts of this operator, parent and exact child. */
	async forwardLines(
		login: string,
		parent: string,
		child: string,
		refs: unknown,
		expectedSession?: string,
	): Promise<string[]> {
		const scope = await this.o.forwardScope?.(
			parent,
			child,
			expectedSession ?? null,
		);
		if (!scope || !validImageRefs(refs))
			fail(
				"bad_request",
				"Attachments can only be forwarded to their selected child",
			);
		const files = this.o.uploaded?.(refs, login, scope);
		if (
			!files ||
			!(await Promise.all(files.map(checkForwardFile))).every(Boolean)
		)
			fail(
				"bad_request",
				"A forwarded attachment expired or belongs to a different session. Attach it again.",
			);
		return files.map((file) =>
			attachedLine({ path: file.path, type: file.mimeType, size: file.size }),
		);
	}

	private transferTarget(as: Principal, agentId: string, uploadId: string) {
		if (as.kind !== "human")
			fail("forbidden", "only the human operator attaches files");
		const address = splitAddress(agentId);
		const localAddress =
			!!address && address.machineId === this.o.machineId?.();
		const id = localAddress && address ? address.localId : agentId;
		// A signed grant already established exact local child ownership.
		const local = this.uploads.has(uploadId) && (!address || localAddress);
		const remote = address && !localAddress ? this.remote : null;
		if (!local && !remote && !this.o.isLocal(id))
			fail("not_found", `no agent ${agentId}`);
		return { id, login: as.login, remote };
	}

	async progress(
		as: Principal,
		agentId: string,
		uploadId: string,
		index: number,
	): Promise<AttachmentProgress> {
		const { id, login, remote } = this.transferTarget(as, agentId, uploadId);
		return remote
			? remote.progress(agentId, { upload: uploadId, index }, as)
			: this.localProgress(login, id, uploadId, index);
	}

	async receive(
		as: Principal,
		agentId: string,
		uploadId: string,
		index: number,
		body: ReadableStream<Uint8Array> | null,
		start?: number,
	): Promise<{ received: number; file: AttachmentSaved }> {
		if (
			start !== undefined &&
			(!Number.isSafeInteger(start) ||
				start < 0 ||
				start > ATTACH_LIMITS.fileBytes)
		)
			fail("bad_request", "invalid upload offset");
		const { id, login, remote } = this.transferTarget(as, agentId, uploadId);
		const resume = start !== undefined;
		const send = async (offset: number, data: Uint8Array) =>
			remote
				? remote.chunk(
						agentId,
						{ upload: uploadId, index, offset, data, resume },
						as,
					)
				: this.write(login, id, uploadId, index, offset, data, resume);
		let offset = start ?? 0;
		let last: AttachmentProgress = {
			received: offset,
			file: null,
		};
		let pending: Uint8Array[] = [];
		let pendingBytes = 0;
		const flush = async () => {
			if (!pendingBytes) return;
			const data =
				pending.length === 1
					? pending[0]!
					: Buffer.concat(pending, pendingBytes);
			pending = [];
			pendingBytes = 0;
			last = await send(offset, data);
			offset = last.received;
		};
		const reader = body?.getReader();
		try {
			while (reader && !last.file) {
				const { done, value } = await reader.read();
				if (done) break;
				if (!value?.length) continue;
				if (offset + pendingBytes + value.length > ATTACH_LIMITS.fileBytes)
					fail("too_large", "the file is over 25 MB");
				if (!remote) {
					last = await send(offset, value);
					offset = last.received;
					continue;
				}
				// A ReadableStream may return an arbitrarily large piece. Batch at
				// most one federation chunk, even when a piece crosses its boundary.
				for (let start = 0; start < value.length && !last.file; ) {
					const end = Math.min(
						value.length,
						start + ATTACH_LIMITS.chunkBytes - pendingBytes,
					);
					pending.push(value.subarray(start, end));
					pendingBytes += end - start;
					start = end;
					if (pendingBytes === ATTACH_LIMITS.chunkBytes) await flush();
				}
			}
			if (last.file) await reader?.cancel().catch(() => {});
			else await flush();
		} finally {
			reader?.releaseLock();
		}
		// An empty body for a file already saved answers what was saved.
		if (!last.file && offset === (start ?? 0))
			last = await send(offset, new Uint8Array(0));
		if (!last.file)
			fail("bad_request", "the upload ended before the whole file arrived");
		return { received: last.received, file: last.file };
	}

	async gc(): Promise<number> {
		await this.expire();
		const root = this.o.dir();
		const before = this.now() - ATTACH_LIMITS.keepMs;
		const partBefore = this.now() - ATTACH_LIMITS.uploadMs * 2;
		let removed = 0;
		let agents: string[];
		try {
			agents = await readdir(root);
		} catch {
			return 0;
		}
		for (const a of agents) {
			const dir = join(root, a);
			let names: string[];
			try {
				names = await readdir(dir);
			} catch {
				continue;
			}
			let left = names.length;
			for (const n of names) {
				const file = join(dir, n);
				const st = await stat(file).catch(() => null);
				if (!st?.isFile()) continue;
				const cutoff = n.endsWith(".part") ? partBefore : before;
				if (st.mtimeMs < cutoff) {
					await unlink(file).catch(() => {});
					removed++;
					left--;
				}
			}
			if (left === 0) await rmdir(dir).catch(() => {});
		}
		return removed;
	}

	/** Uploads past their time: close and remove their partial files. */
	private async expire() {
		const now = this.now();
		for (const u of [...this.uploads.values()])
			if (u.expiresAt <= now && !u.files.some((file) => file.busy))
				await this.drop(u);
	}

	private async drop(u: Upload) {
		this.uploads.delete(u.id);
		for (const f of u.files) if (!f.saved) await this.reset(f);
	}

	private async reset(f: UploadFile) {
		await f.handle?.close().catch(() => {});
		f.handle = null;
		f.hash = null;
		f.received = 0;
		f.image = null;
		f.header = Buffer.alloc(0);
		await unlink(`${f.path}.part`).catch(() => {});
	}
}

/** Check the stored receipt again before revealing the path to the parent. */
async function checkForwardFile(saved: UploadedImage): Promise<boolean> {
	const file = await open(
		saved.path,
		constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK,
	).catch(() => null);
	if (!file) return false;
	try {
		const st = await file.stat();
		if (
			!st.isFile() ||
			st.size !== saved.size ||
			!st.size ||
			st.size > ATTACH_LIMITS.fileBytes
		)
			return false;
		const hash = createHash("sha256");
		let bytes = 0;
		for await (const data of file.createReadStream({
			end: st.size - 1,
			autoClose: false,
		})) {
			bytes += data.length;
			hash.update(data);
		}
		return bytes === saved.size && hash.digest("hex") === saved.sha256;
	} catch {
		return false;
	} finally {
		await file.close().catch(() => {});
	}
}

/** The type to report: the sniffed image type, else the browser's (never an image it isn't). */
function savedType(declared: string, image: string | null): string {
	if (image) return image;
	if (!declared || declared.startsWith("image/"))
		return "application/octet-stream";
	return declared;
}
