import type { Hono } from "hono";
import type * as W from "../../src/http/wire.ts";
import { fileWriteParams, looksSecret } from "../../src/service/files.ts";
import {
	fileProgress,
	openUpload,
	putFile,
	searchFiles,
} from "./attachments.ts";
import { changeFile, changesSummary } from "./changes.ts";
import {
	act,
	agentOr404,
	badRequest,
	err,
	fileEdits,
	jsonBody,
	notFound,
	requireActing,
	sha256,
} from "./http.ts";
import { SCREENSHOT } from "./images.ts";
import { subagentById } from "./subagents.ts";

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

export function mountFileRoutes(app: Hono) {
	const changesAgent = (id: string) => {
		const child = subagentById(id);
		const owner = agentOr404(child?.canReadChanges ? child.parentId : id);
		return child ? { ...owner, id, name: child.name } : owner;
	};
	const changesMode = (raw: string | undefined) => {
		const mode = raw ?? "worktree";
		if (mode !== "worktree" && mode !== "base")
			throw badRequest("mode: expected worktree or base");
		return mode;
	};
	const attachmentAgent = (id: string) => {
		const child = subagentById(id);
		if (child?.messaging.mode !== "direct" || child.state === "done")
			agentOr404(id);
		return id;
	};
	const checkFileAgent = (id: string) => {
		if (!subagentById(id)?.cwd) agentOr404(id);
		return id;
	};

	app.get("/agents/:id/changes", (c) =>
		c.json(
			changesSummary(
				changesAgent(c.req.param("id")),
				changesMode(c.req.query("mode")),
			),
		),
	);
	app.get("/agents/:id/changes/file", (c) => {
		const path = c.req.query("path");
		if (!path) throw badRequest("path: required");
		const d = changeFile(
			changesAgent(c.req.param("id")),
			changesMode(c.req.query("mode")),
			path,
		);
		if (!d) throw notFound(`no change to ${path}`);
		return c.json(d);
	});
	app.post("/agents/:id/attachments", async (c) => {
		const id = attachmentAgent(c.req.param("id"));
		const b = (await jsonBody(c.req.raw)) as {
			manifest?: unknown;
			assertion?: unknown;
		};
		await requireActing(
			c.req.raw,
			"attachments.upload",
			{ agent: id },
			b.manifest ?? null,
			b.assertion,
		);
		return c.json(openUpload(id, b.manifest));
	});
	app.get("/agents/:id/attachments/:uploadId/:index", (c) =>
		c.json(
			fileProgress(
				attachmentAgent(c.req.param("id")),
				c.req.param("uploadId"),
				Number(c.req.param("index")),
			),
		),
	);
	app.put("/agents/:id/attachments/:uploadId/:index", async (c) => {
		const offset = c.req.header("Upload-Offset");
		return c.json(
			putFile(
				attachmentAgent(c.req.param("id")),
				c.req.param("uploadId"),
				Number(c.req.param("index")),
				new Uint8Array(await c.req.arrayBuffer()),
				offset === undefined ? undefined : Number(offset),
			),
		);
	});
	app.get("/agents/:id/files", (c) => {
		const id = c.req.param("id");
		if (!subagentById(id)) agentOr404(id);
		return c.json({
			agent: id,
			available: true,
			items: searchFiles(c.req.query("q") ?? ""),
		});
	});
	app.get("/agents/:id/files/tree", (c) =>
		c.json(
			mockTree(checkFileAgent(c.req.param("id")), c.req.query("path") ?? ""),
		),
	);
	app.get("/agents/:id/files/content", (c) => {
		const id = checkFileAgent(c.req.param("id"));
		const path = c.req.query("path");
		if (!path) throw badRequest("path: required");
		if (c.req.query("raw") === "1") {
			const image = mockImage(path);
			if (!image)
				throw err(415, "unsupported_media", "the file is not an image");
			return new Response(image as Uint8Array<ArrayBuffer>, {
				headers: {
					"Content-Type": "image/png",
					"Content-Disposition": "inline",
					"X-Content-Type-Options": "nosniff",
					"Content-Security-Policy": "sandbox; default-src 'none'",
				},
			});
		}
		const edited = fileEdits.get(`${id}\0${path}`);
		if (edited !== undefined && !looksSecret(path))
			return c.json({
				agent: id,
				path,
				available: true,
				kind: "text" as const,
				size: Buffer.byteLength(edited, "utf8"),
				repoPath: path,
				text: edited,
				hash: sha256(edited),
			});
		const base = mockContent(id, path, c.req.query("reveal") === "1");
		return c.json(
			base.available &&
				base.kind === "text" &&
				!base.truncated &&
				typeof base.text === "string"
				? { ...base, hash: sha256(base.text) }
				: base,
		);
	});
	app.post("/agents/:id/files/write", async (c) => {
		const id = checkFileAgent(c.req.param("id"));
		const p = fileWriteParams(
			await act(
				c,
				"files.write",
				{ agent: id },
				{
					params: (x) => {
						fileWriteParams(x);
						return x;
					},
				},
			),
		);
		if (p.path.split("/").includes(".git") || looksSecret(p.path))
			throw err(
				403,
				"forbidden",
				"Refusing to write to a protected or secret file.",
			);
		const key = `${id}\0${p.path}`;
		const edited = fileEdits.get(key);
		const existing =
			edited !== undefined
				? { kind: "text", text: edited }
				: mockContent(id, p.path, true);
		const currentHash =
			existing.kind === "text" && typeof existing.text === "string"
				? sha256(existing.text)
				: null;
		if (
			p.expectedHash &&
			currentHash &&
			p.expectedHash !== currentHash &&
			!p.force
		)
			throw err(409, "conflict", "File changed on disk since you loaded it.");
		fileEdits.set(key, p.content);
		return c.json({
			path: p.path,
			size: Buffer.byteLength(p.content, "utf8"),
			hash: sha256(p.content),
			savedAt: Date.now(),
		} satisfies W.FileWriteResult);
	});
}
