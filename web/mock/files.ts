import type * as W from "../../src/http/wire.ts";
import { SCREENSHOT } from "./images.ts";

const SAMPLE_SVG =
	'<svg xmlns="http://www.w3.org/2000/svg" width="160" height="80"><rect width="160" height="80" rx="12" fill="#3b82f6"/><text x="80" y="46" text-anchor="middle" fill="#fff" font-family="sans-serif" font-size="16">Pulsar SVG</text></svg>\n';
const SAMPLE_MP4 = new Uint8Array([
	0, 0, 0, 0x18, 0x66, 0x74, 0x79, 0x70, 0x69, 0x73, 0x6f, 0x6d, 0, 0, 2, 0,
	0x69, 0x73, 0x6f, 0x6d, 0x69, 0x73, 0x6f, 0x32,
]);
const SAMPLE_WAV = new Uint8Array([
	0x52, 0x49, 0x46, 0x46, 0x24, 0, 0, 0, 0x57, 0x41, 0x56, 0x45, 0x66, 0x6d,
	0x74, 0x20, 0x10, 0, 0, 0, 1, 0, 1, 0, 0x44, 0xac, 0, 0, 0x88, 0x58, 1, 0, 2,
	0, 0x10, 0, 0x64, 0x61, 0x74, 0x61, 0, 0, 0, 0,
]);

const FILES: Record<string, string | Uint8Array> = {
	"README.md":
		"# demo\n\nA small app for the file viewer.\n\n- Check `src/auth/refresh.ts`\n- See [package.json](package.json)\n",
	"package.json": '{\n  "name": "demo",\n  "private": true\n}\n',
	"data/metrics.csv":
		"service,requests,latency_ms\napi,1240,18\nweb,980,24\nmesh,410,11\n",
	"src/auth/refresh.ts": `import { Mutex } from "../util/mutex.ts";\nimport type { Session } from "./session.ts";\n\nconst lock = new Mutex();\n\n/** Refreshes the session's token once, however many callers race. */\nexport async function refresh(session: Session): Promise<Session> {\n\treturn lock.run(async () => {\n\t\tif (!session.expired()) return session;\n\t\treturn doRefresh(session);\n\t});\n}\n`,
	"src/auth/session.ts": `export interface Session {\n\ttoken: string;\n\texpiresAt: number;\n\texpired(): boolean;\n}\n\nexport function getSession(): Session {\n\treturn current;\n}\n`,
	"src/util/mutex.ts": "export class Mutex {}\n",
	"out/qa/report.html":
		"<!doctype html>\n<h1>QA report</h1>\n<p>All checks passed.</p>\n",
	"docs/shot.png": SCREENSHOT,
	"docs/logo.svg": SAMPLE_SVG,
	"media/demo.mp4": SAMPLE_MP4,
	"media/chime.wav": SAMPLE_WAV,
	"bin/tool": new Uint8Array([0x7f, 0x45, 0x4c, 0x46, 0, 0, 0, 1]),
	".env.local": "API_TOKEN=mock-not-a-real-token\n",
};
const isDir = (p: string) =>
	p === "" || Object.keys(FILES).some((f) => f.startsWith(`${p}/`));
const badPath = (p: string) =>
	p.startsWith("/") ||
	p.split("/").some((s) => s === "" || s === "." || s === "..");

export function mockTree(agent: string, path: string): W.FileTree {
	const dir = path.replace(/\/+$/, "");
	if ((dir && badPath(dir)) || !isDir(dir))
		return {
			agent,
			path: dir,
			available: false,
			reason: "not_found",
			entries: [],
		};
	const lead = dir ? `${dir}/` : "";
	const seen = new Map<string, W.FileEntry>();
	for (const f of Object.keys(FILES)) {
		if (!f.startsWith(lead)) continue;
		const rest = f.slice(lead.length);
		const name = rest.split("/")[0]!;
		seen.set(name, {
			name,
			path: lead + name,
			kind: rest.includes("/") ? "dir" : "file",
		});
	}
	return {
		agent,
		path: dir,
		available: true,
		entries: [...seen.values()].sort(
			(a, b) =>
				(a.kind === b.kind ? 0 : a.kind === "dir" ? -1 : 1) ||
				a.name.localeCompare(b.name),
		),
	};
}

const looksSecret = (p: string) =>
	/^\.env(\..+)?$/.test(p.split("/").pop() ?? "") &&
	!/\.(example|sample|template)$/.test(p);

export function mockContent(
	agent: string,
	path: string,
	reveal = false,
): W.FileContent {
	const none = (reason: string): W.FileContent => ({
		agent,
		path,
		available: false,
		reason,
	});
	if (badPath(path)) return none("not_found");
	if (path.split("/").includes(".git")) return none("refused");
	const data = FILES[path];
	if (data === undefined) return none(isDir(path) ? "not_file" : "not_found");
	const base = {
		agent,
		path,
		available: true,
		size:
			typeof data === "string"
				? new TextEncoder().encode(data).length
				: data.length,
		repoPath: path,
	};
	if (!reveal && looksSecret(path)) return { ...base, kind: "sensitive" };
	if (path.endsWith(".svg"))
		return { ...base, kind: "image", mediaType: "image/svg+xml" };
	if (path.endsWith(".mp4"))
		return { ...base, kind: "video", mediaType: "video/mp4" };
	if (path.endsWith(".wav"))
		return { ...base, kind: "audio", mediaType: "audio/wav" };
	if (typeof data === "string") return { ...base, kind: "text", text: data };
	return path.endsWith(".png")
		? { ...base, kind: "image", mediaType: "image/png" }
		: { ...base, kind: "binary" };
}
export const mockImage = (path: string) => {
	const d = FILES[path];
	return d instanceof Uint8Array && path.endsWith(".png") ? d : null;
};
export function mockRaw(
	path: string,
	download = false,
): { data: Uint8Array; mediaType: string } | null {
	if (badPath(path) || looksSecret(path)) return null;
	const d = FILES[path];
	if (d === undefined) return null;
	const bytes =
		typeof d === "string" ? new TextEncoder().encode(d) : new Uint8Array(d);
	if (path.endsWith(".png")) return { data: bytes, mediaType: "image/png" };
	if (path.endsWith(".svg")) return { data: bytes, mediaType: "image/svg+xml" };
	if (path.endsWith(".mp4")) return { data: bytes, mediaType: "video/mp4" };
	if (path.endsWith(".wav")) return { data: bytes, mediaType: "audio/wav" };
	return download
		? { data: bytes, mediaType: "application/octet-stream" }
		: null;
}
