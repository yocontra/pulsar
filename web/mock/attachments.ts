import { createHash, randomBytes } from "node:crypto";
import type * as W from "../../src/http/wire.ts";
import { RpcError } from "../../src/rpc.ts";
import { parseManifest, safeName } from "../../src/service/attachments.ts";
import { FILES_MAX, rankFiles } from "../../src/service/files.ts";
import { sniffImage } from "../../src/transcripts/tailer.ts";

interface MockUpload {
	agent: string;
	files: { name: string; type: string; size: number; sha256: string }[];
	expiresAt: number;
	partial: Map<number, Buffer>;
	saved: Map<number, W.AttachmentSaved>;
	flaked: Set<number>;
}
const uploads = new Map<string, MockUpload>();

export function openUpload(agent: string, params: unknown): W.AttachmentUpload {
	const m = parseManifest(params);
	const id = randomBytes(12).toString("base64url");
	const now = Date.now();
	for (const [k, u] of uploads) if (u.expiresAt <= now) uploads.delete(k);
	const expiresAt = now + 15 * 60_000;
	uploads.set(id, {
		agent,
		files: m.files,
		expiresAt,
		partial: new Map(),
		saved: new Map(),
		flaked: new Set(),
	});
	return {
		upload: id,
		resumable: true,
		expiresAt,
		files: m.files.map((f, index) => ({ index, name: safeName(f.name) })),
	};
}

function uploadFile(agent: string, upload: string, index: number) {
	const u = uploads.get(upload);
	if (!u || u.agent !== agent)
		throw new RpcError("not_found", "no such upload");
	if (u.expiresAt <= Date.now())
		throw new RpcError("gone", "the upload expired");
	const f = u.files[index];
	if (!f) throw new RpcError("not_found", "no such file in the upload");
	return { u, f };
}

export function fileProgress(
	agent: string,
	upload: string,
	index: number,
): W.AttachmentProgress {
	const { u } = uploadFile(agent, upload, index);
	const file = u.saved.get(index) ?? null;
	return { received: file?.size ?? u.partial.get(index)?.length ?? 0, file };
}

export function putFile(
	agent: string,
	upload: string,
	index: number,
	suffix: Uint8Array,
	offset?: number,
): W.AttachmentPut {
	const { u, f } = uploadFile(agent, upload, index);
	const saved = u.saved.get(index);
	if (saved) return { received: saved.size, file: saved };
	const prefix = offset === undefined ? undefined : u.partial.get(index);
	if (offset !== undefined && offset !== (prefix?.length ?? 0))
		throw new RpcError("conflict", "the confirmed offset changed");
	const bytes = prefix ? Buffer.concat([prefix, suffix]) : Buffer.from(suffix);
	if (f.name.startsWith("flaky") && !u.flaked.has(index)) {
		u.flaked.add(index);
		u.partial.set(index, bytes.subarray(0, Math.floor(bytes.length / 2)));
		throw new RpcError("unreachable", "the connection dropped");
	}
	if (bytes.length !== f.size)
		throw new RpcError(
			"bad_request",
			"the upload ended before the whole file arrived",
		);
	if (createHash("sha256").update(bytes).digest("hex") !== f.sha256)
		throw new RpcError(
			"bad_request",
			`'${safeName(f.name)}' changed in transit; attach it again`,
		);
	u.partial.delete(index);
	const image = sniffImage(bytes);
	const name = safeName(f.name);
	const id = randomBytes(18).toString("base64url");
	const file: W.AttachmentSaved = {
		...(image && { imageRef: id, imageDelivery: "path" as const }),
		name,
		type:
			image ??
			(f.type && !f.type.startsWith("image/")
				? f.type
				: "application/octet-stream"),
		size: f.size,
		path: `/Users/mock/.local/state/pulsar/attachments/${agent.replace(/[^\w.-]/g, "_")}/up_${id}-${name}`,
	};
	u.saved.set(index, file);
	if (f.name === "lost-response.txt")
		throw new RpcError("unreachable", "the connection dropped after saving");
	return { received: bytes.length, file };
}

const PATHS =
	"README.md CHANGELOG.md package.json docs/app.md docs/delivery.md src/cli.ts src/service/index.ts src/service/attachments.ts src/transport/http.ts web/src/components/Composer.tsx web/src/components/DesktopLayout.tsx web/src/lib/registry.tsx web/src/session/Transcript.tsx web/src/styles/app.css test/attachments.test.ts".split(
		" ",
	);
const ITEMS: W.FileHit[] = (() => {
	const dirs = new Set<string>();
	for (const p of PATHS) {
		const segs = p.split("/");
		for (let i = 1; i < segs.length; i++) dirs.add(segs.slice(0, i).join("/"));
	}
	return [
		...[...dirs].map((path) => ({ path, kind: "dir" as const })),
		...PATHS.map((path) => ({ path, kind: "file" as const })),
	];
})();
export const searchFiles = (q: string): W.FileHit[] =>
	rankFiles(ITEMS, q).slice(0, FILES_MAX);
