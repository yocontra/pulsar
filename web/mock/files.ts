import type * as W from "../../src/http/wire.ts";
import { SCREENSHOT } from "./images.ts";

const FILES: Record<string, string | Uint8Array> = {
	"README.md": "# demo\n\nA small app for the file viewer.\n",
	"package.json": '{\n  "name": "demo",\n  "private": true\n}\n',
	"src/auth/refresh.ts": `import { Mutex } from "../util/mutex.ts";\nimport type { Session } from "./session.ts";\n\nconst lock = new Mutex();\n\n/** Refreshes the session's token once, however many callers race. */\nexport async function refresh(session: Session): Promise<Session> {\n\treturn lock.run(async () => {\n\t\tif (!session.expired()) return session;\n\t\treturn doRefresh(session);\n\t});\n}\n`,
	"src/auth/session.ts": `export interface Session {\n\ttoken: string;\n\texpiresAt: number;\n\texpired(): boolean;\n}\n\nexport function getSession(): Session {\n\treturn current;\n}\n`,
	"src/util/mutex.ts": "export class Mutex {}\n",
	"out/qa/report.html":
		"<!doctype html>\n<h1>QA report</h1>\n<p>All checks passed.</p>\n",
	"docs/shot.png": SCREENSHOT,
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
	if (typeof data === "string") return { ...base, kind: "text", text: data };
	return path.endsWith(".png")
		? { ...base, kind: "image", mediaType: "image/png" }
		: { ...base, kind: "binary" };
}
export const mockImage = (path: string) => {
	const d = FILES[path];
	return d instanceof Uint8Array && path.endsWith(".png") ? d : null;
};
