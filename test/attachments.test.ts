import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { createHash } from "node:crypto";
import * as fs from "node:fs";
import { join } from "node:path";
import {
	attachedLine,
	attachedUploadId,
	splitAttached,
} from "../src/attached-text.ts";
import { acpPrompt } from "../src/harnesses/acp-prompt.ts";
import type {
	AttachmentManifest,
	AttachmentUpload,
	FileSearch,
} from "../src/http/wire.ts";
import {
	ATTACH_LIMITS,
	Attachments,
	parseManifest,
	safeName,
} from "../src/service/attachments.ts";
import { Files, MAX_PATHS, rankFiles } from "../src/service/files.ts";
import type { PulsarService } from "../src/service/index.ts";
import { OutgoingPreviews } from "../src/service/outgoing-previews.ts";
import { Store } from "../src/store.ts";
import type { TranscriptEvent } from "../src/transcripts/types.ts";
import type { Message } from "../src/types.ts";
import { withUploadedImagePaths } from "../src/upload-images.ts";
import { cleanupRepos, g, gitRepo } from "./git-repo.ts";
import { errorCodeOf as code, withTempDir } from "./helpers.ts";
import {
	createHttpRig,
	DEFAULT_OWNER as OWNER,
	DEFAULT_VERIFIED as VERIFIED,
} from "./http-harness.ts";

/** Attachments and `@` file listing on one node. */
const USER = { kind: "human" as const, login: OWNER, node: "phone" };
const B = (s: string) => Buffer.from(s);
const sha = (b: Uint8Array) => createHash("sha256").update(b).digest("hex");
const PNG = Buffer.concat([
	Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
	Buffer.alloc(200, 7),
]);
const nonce = () => `n${Math.random().toString(36).slice(2)}0000000000000000`;
const spec = (name: string, d: Uint8Array, type = "") => ({
	name,
	type,
	size: d.length,
	sha256: sha(d),
});
let rig: Awaited<ReturnType<typeof createHttpRig>>;
let attachDir: string;
let store: Store;
let svc: PulsarService;
let agentId: string;
let repo: string;
const open = (files: AttachmentManifest["files"]) =>
	svc.acting.run(
		VERIFIED,
		"attachments.upload",
		{ agent: agentId },
		{
			nonce: nonce(),
			files,
		},
	) as Promise<AttachmentUpload>;
const up1 = async (n: string, d: Uint8Array, t = "") =>
	(await open([spec(n, d, t)])).upload;
const w = (u: string, d: Uint8Array, off = 0, i = 0) =>
	svc.attachments.write(OWNER, agentId, u, i, off, d);
const wOk = async (u: string, d: Uint8Array, off = 0, i = 0) =>
	(await w(u, d, off, i)).file!;
const wErr = async (
	u: string,
	d: Uint8Array,
	err: string,
	off = 0,
	o = OWNER,
	a = agentId,
) => expect(await code(svc.attachments.write(o, a, u, 0, off, d))).toBe(err);
const startOn = (att: Attachments, n: string, d: Uint8Array, ag = agentId) =>
	att.handler({
		user: VERIFIED,
		agent: ag,
		params: { nonce: nonce(), files: [spec(n, d)] },
	} as Parameters<typeof att.handler>[0]) as Promise<AttachmentUpload>;
const localAtt = (d: string, o: Record<string, unknown> = {}) =>
	new Attachments({ dir: () => d, isLocal: () => true, ...o });
const rejects = (p: Promise<unknown>, msg?: string) =>
	msg ? expect(p).rejects.toThrow(msg) : expect(p).rejects.toThrow();
const sendMsg = (body: string, imageRefs?: string[]) =>
	svc.app.send(USER, { ids: [agentId], body, imageRefs, priority: "fyi" });
const baseAt = () => `/agents/${encodeURIComponent(agentId)}/attachments`;
const put = (u: string, body: Buffer, off?: number) =>
	rig.api(`${baseAt()}/${u}/0`, {
		method: "PUT",
		headers: off === undefined ? undefined : { "Upload-Offset": String(off) },
		body,
	});
const getJ = async (u: string) => (await rig.api(`${baseAt()}/${u}/0`)).json();
const parts = (d: string) =>
	fs.readdirSync(d).filter((n) => n.endsWith(".part"));
const searchMock = (fn?: unknown, q = "") =>
	new Files((id) => svc.registry.get(id), Date.now, fn as never).search(
		agentId,
		q,
	);
async function withReopened<T>(fn: (s: Store) => Promise<T>) {
	const s = new Store(join(rig.dir!, "pulsar.db"));
	try {
		return await fn(s);
	} finally {
		s.close();
	}
}
beforeAll(async () => {
	rig = await createHttpRig({
		prefix: "attach",
		tempDir: true,
		service: (d) => ({ attachments: { dir: () => join(d!, "attachments") } }),
		http: { hub: { coalesceMs: 60_000 } },
	});
	attachDir = join(rig.dir!, "attachments");
	store = rig.store;
	svc = rig.service;
	repo = gitRepo();
	agentId = rig.seedAgent({ sessionId: "s-attach", cwd: repo }).id;
});
afterAll(async () => {
	await rig.close();
	cleanupRepos();
});

test("image references survive retries and a reopened store, bound to the signed upload", async () => {
	const up = await up1("pixel.png", PNG, "image/png");
	await w(up, PNG.subarray(0, 2));
	const done = await w(up, PNG.subarray(2), 2);
	expect(done.file?.imageDelivery).toBe("path");
	const ref = done.file!.imageRef!;
	expect(ref).toMatch(/^[A-Za-z0-9_-]{24}$/);
	expect((await wOk(up, PNG)).imageRef).toBe(ref);
	await withReopened(async (re) => {
		const imgs = re.uploadedImages([ref], OWNER, agentId)!;
		const img = imgs[0]!;
		const b64 = PNG.toString("base64");
		expect(await acpPrompt("pixel", imgs)).toEqual([
			{ type: "text", text: "pixel" },
			{ type: "image", mimeType: "image/png", data: b64 },
		]);
		await rejects(acpPrompt("pixel", [{ ...img, expiresAt: 0 }]), "expired");
		const imgOf = (r = ref, o = OWNER, a = agentId, t?: number) =>
			re.uploadedImages([r], o, a, t);
		expect(imgOf(ref, OWNER, "other")).toBeNull();
		expect(imgOf(ref, "other")).toBeNull();
		const exp = Date.now() + ATTACH_LIMITS.keepMs + 1;
		expect(imgOf(ref, OWNER, agentId, exp)).toBeNull();
		expect(imgOf("A".repeat(24))).toBeNull();
		await rejects(sendMsg("image", ["A".repeat(24)]), "Attach it again");
		const p0 = img.path;
		const line = `Attached: ${p0} (image/png, ${PNG.length} B)`;
		const extra = { ...img, path: "/another-upload/pic.png" };
		const merged = withUploadedImagePaths(`caption\n\n${line}`, [img, extra]);
		const mp = splitAttached(merged).files.map((f) => f.path);
		expect(mp).toEqual([p0, extra.path]);
		for (const body of ["image via reference", `image and path\n\n${line}`]) {
			const sent = await sendMsg(body, [ref]);
			if (sent.dryRun) throw Error("expected send");
			expect(sent.message.body.split(p0)).toHaveLength(2);
			expect(sent.message.body).toContain(`Attached: ${p0} (image/png,`);
		}
		const txt = `Attached: ${p0} (image/png, 208 B)`;
		expect(await acpPrompt(txt)).toEqual([{ type: "text", text: txt }]);
		fs.writeFileSync(p0, Buffer.alloc(PNG.length, 0));
		await rejects(acpPrompt("pixel", imgs), "changed");
		fs.rmSync(p0);
		await rejects(acpPrompt("pixel", imgs), "unavailable");
	});
});

test("failed verification, persistence, and rename can retry from zero", async () => {
	let fail = true;
	const att = localAtt(attachDir, {
		rememberImage() {
			if (fail) throw Error("unable to remember");
		},
	});
	const wt = (u: string, d: Uint8Array, off = 0) =>
		att.write(OWNER, agentId, u, 0, off, d);
	const start = async (n: string, d: Uint8Array) =>
		(await startOn(att, n, d)).upload;
	const text = Buffer.alloc(PNG.length, 65);
	const u1 = await start("first", text);
	await rejects(wt(u1, PNG), "changed in transit");
	const f1 = (await wt(u1, text)).file!;
	expect(f1.imageRef).toBeUndefined();
	expect(f1.type).toBe("application/octet-stream");
	const u2 = await start("second", PNG);
	await rejects(wt(u2, PNG), "unable to remember");
	fail = false;
	expect((await wt(u2, PNG)).file?.imageRef).toMatch(/^[\w-]{24}$/);
	const u3 = await start("rename", PNG);
	await wt(u3, PNG.subarray(0, 2));
	const dirs = fs.readdirSync(attachDir).map((d) => join(attachDir, d));
	const blk = dirs
		.flatMap((d) => parts(d).map((f) => join(d, f)))
		.find((n) => n.endsWith("-rename.part"))!
		.slice(0, -5);
	fs.mkdirSync(blk);
	await rejects(wt(u3, PNG.subarray(2), 2));
	fs.rmSync(blk, { recursive: true });
	expect((await wt(u3, PNG)).file?.imageRef).toMatch(/^[\w-]{24}$/);
});

test("queue edits may keep or remove only originally attached images", async () => {
	const refs = ["a".repeat(24), "b".repeat(24)];
	const ls = refs.map(
		(id) => `Attached: /work/up_${id}-pic.png (image/png, 70 B)`,
	);
	const sent = await sendMsg("queue fixture");
	if (sent.dryRun) throw Error("expected message");
	const id = "edited-uploads-fixture";
	const b = (h: string, s = ls) => [h, ...s].join("\n");
	store.addMessage({
		...sent.message,
		id,
		body: b("caption"),
		imageRefs: refs,
	});
	const set = (next: string) => {
		store.setMessageBody(id, next);
		return store.getMessage(id)?.imageRefs;
	};
	expect(set(b("new caption"))).toEqual(refs);
	expect(set(b("new caption", [ls[1]!]))).toEqual([refs[1]!]);
	expect(set(b("new caption"))).toEqual([refs[1]!]);
	expect(set("caption only")).toBeUndefined();
});

describe("manifest", () => {
	const one = spec("a.txt", B("hi"));
	const { imageBytes: IMG, fileBytes: FILE, nameChars: MAXN } = ATTACH_LIMITS;
	const bad = (o: Partial<AttachmentManifest["files"][0]>, n = nonce()) => ({
		nonce: n,
		files: [{ ...one, ...o }],
	});
	test.each([
		["count", { nonce: nonce(), files: Array(11).fill(one) }, "up to 10 files"],
		["empty", bad({ size: 0 }), "is empty"],
		["image size", bad({ type: "image/png", size: IMG + 1 }), "too large"],
		["file size", bad({ size: FILE + 1 }), "too large"],
		["hash", bad({ sha256: "x" }), "sha256"],
		["nonce", bad({}, "short"), "nonce"],
	])("rejects %s", (_l, m, err) => expect(() => parseManifest(m)).toThrow(err));
	test("allows non-image files up to 25 MB", () => {
		parseManifest(bad({ size: IMG + 1 }));
	});
	test.each([
		["../../etc/passwd", "passwd"],
		["..\\x\\.ssh", "ssh"],
		["a\u0000b`$(rm).png", "ab__(rm).png"],
		["...", "file"],
	])("safeName(%j) -> %j", (raw, clean) => expect(safeName(raw)).toBe(clean));
	test("safeName caps length while preserving extension", () => {
		const capped = safeName(`${"x".repeat(300)}.png`);
		expect(capped).toMatch(/^x+\.png$/);
		expect(capped.length).toBe(MAXN);
	});
});

describe("uploads on this node", () => {
	test("needs a passkey session", async () => {
		const m = { nonce: nonce(), files: [spec("a.txt", B("hi"))] };
		const p = svc.acting.run(USER, "attachments.upload", { agent: agentId }, m);
		expect(await code(p)).toBe("session_required");
	});
	test("saves 0600 files in 0700 folders; images sniffed", async () => {
		const text = B("notes\n");
		const up = await open([
			spec("notes.txt", text, "text/plain"),
			spec("shot", PNG),
		]);
		const names = up.files.map((f) => f.name);
		expect(names).toEqual(["notes.txt", "shot"]);
		const a = await wOk(up.upload, text);
		expect(a).toMatchObject({ name: "notes.txt", type: "text/plain", size: 6 });
		const p1 = await w(up.upload, PNG.subarray(0, 100), 0, 1);
		expect(p1).toEqual({ received: 100, file: null });
		const b = await wOk(up.upload, PNG.subarray(100), 100, 1);
		expect(b.type).toBe("image/png");
		expect(fs.readFileSync(b.path)).toEqual(PNG);
		expect(b.path.startsWith(attachDir)).toBe(true);
		if (process.platform !== "win32") {
			expect(fs.statSync(b.path).mode & 0o777).toBe(0o600);
			expect(fs.statSync(join(b.path, "..")).mode & 0o777).toBe(0o700);
		}
		const sql =
			"SELECT ok FROM audit WHERE op = 'attachments.upload' ORDER BY id DESC";
		expect((store.db.prepare(sql).get() as { ok: number }).ok).toBe(1);
	});
	test("a claimed image that isn't one is not reported as an image", async () => {
		const d = B("not really a png");
		const f = await wOk(await up1("x.png", d, "image/png"), d);
		expect(f.type).toBe("application/octet-stream");
	});
	test("an image over 10 MB declared as a file is refused once sniffed", async () => {
		const f = {
			name: "big.bin",
			type: "",
			size: ATTACH_LIMITS.imageBytes + 10,
			sha256: "0".repeat(64),
		};
		await wErr((await open([f])).upload, PNG, "too_large");
	});
	test("wrong hash, offset, login, agent, extra bytes", async () => {
		const d = B("abcdef");
		const up = await up1("a.txt", d);
		await wErr(up, d, "not_found", 0, "other@x");
		await wErr(up, d, "not_found", 0, OWNER, "pi:other");
		await wErr(up, d, "bad_request", 3);
		await wErr(up, B("abcdefg"), "too_large");
		await rejects(w(up, B("abcdeX")), "changed in transit");
		const ok = await wOk(up, d);
		expect(ok.size).toBe(6);
		expect((await wOk(up, d)).path).toBe(ok.path);
		await wErr(up, d, "bad_request", 3);
		expect(parts(join(ok.path, ".."))).toEqual([]);
	});
	test("a local write in pieces continues at the returned offset", async () => {
		const d = B("0123456789abcdefghij");
		const up = await up1("parts.txt", d);
		let at = 0;
		let saved = null as Awaited<ReturnType<typeof w>>["file"];
		for (const n of [7, 7, 6]) {
			const r = await w(up, d.subarray(at, at + n), at);
			at = r.received;
			saved = r.file;
		}
		expect(at).toBe(20);
		expect(fs.readFileSync(saved!.path, "utf8")).toBe(d.toString());
		const rs = new ReadableStream({
			start(c) {
				for (let i = 0; i < d.length; i += 3) c.enqueue(d.subarray(i, i + 3));
				c.close();
			},
		});
		const r = await svc.attachments.receive(
			USER,
			agentId,
			await up1("s.txt", d),
			0,
			rs,
		);
		expect(fs.readFileSync(r.file.path, "utf8")).toBe(d.toString());
	});
	test("an upload expires: gone, and no partial file left", async () => {
		let t = 1_000_000;
		const dirX = join(rig.dir!, "expiry");
		const att = localAtt(dirX, { now: () => t });
		const d = B("abcdef");
		const up = (await startOn(att, "e.txt", d, "pi:x")).upload;
		const wt = (off: number, s: Uint8Array) =>
			att.write(OWNER, "pi:x", up, 0, off, s);
		await wt(0, d.subarray(0, 3));
		t += ATTACH_LIMITS.uploadMs + 1;
		expect(await code(wt(3, d.subarray(3)))).toBe("gone");
		expect(parts(join(dirX, "pi_x"))).toEqual([]);
	});
	test("GC removes files older than a week", async () => {
		const d = B("old");
		const r = await wOk(await up1("old.txt", d), d);
		const k = await wOk(await up1("new.txt", d), d);
		const old = (Date.now() - ATTACH_LIMITS.keepMs - 60_000) / 1000;
		fs.utimesSync(r.path, old, old);
		expect(await svc.attachments.gc()).toBeGreaterThanOrEqual(1);
		expect(() => fs.statSync(r.path)).toThrow();
		expect(fs.statSync(k.path).isFile()).toBe(true);
	});
});

describe("HTTP", () => {
	test("PUT streams past the 2 MB JSON limit", async () => {
		const d = Buffer.alloc(3 * 1024 * 1024, 1);
		const res = await put(await up1("big.bin", d), d);
		expect(res.status).toBe(200);
		const body = (await res.json()) as { file: { path: string; size: number } };
		expect(body.file.size).toBe(d.length);
		expect(sha(fs.readFileSync(body.file.path))).toBe(sha(d));
	});
	test.each([
		[401, "manifest needs passkey", "unauth", ""],
		[
			400,
			"short PUT body",
			"short",
			"the upload ended before the whole file arrived",
		],
		[413, "JSON body > 2 MB", "bigJson", ""],
		[413, "PUT > 25 MB", "bigPut", ""],
	] as const)("status %i: %s", async (status, _l, key, msg) => {
		const res = await (key === "unauth"
			? rig.post(baseAt(), {
					manifest: { nonce: nonce(), files: [spec("a", B("a"))] },
				})
			: key === "short"
				? put(await up1("short.txt", B("the whole file")), B("the w"))
				: key === "bigJson"
					? rig.post("/send", { body: "x".repeat(3 * 1024 * 1024) })
					: put("nope", Buffer.alloc(ATTACH_LIMITS.fileBytes + 1)));
		expect(res.status).toBe(status);
		if (msg)
			expect(
				((await (res as Response).json()) as { error: { message: string } })
					.error.message,
			).toBe(msg);
	});
	test("GET confirms the saved prefix and PUT appends only at that byte offset", async () => {
		const d = B("the whole resumable attachment");
		const up = await open([spec("resume.txt", d)]);
		expect(up.resumable).toBe(true);
		const p = async (b: Buffer, off?: number) =>
			(await put(up.upload, b, off)).status;
		expect(await p(d.subarray(0, 8), 0)).toBe(400);
		const got = await rig.api(`${baseAt()}/${up.upload}/0`);
		expect(got.headers.get("Cache-Control")).toBe("no-store");
		expect(await got.json()).toEqual({ received: 8, file: null });
		expect(await p(d, 0)).toBe(409);
		expect(await p(d.subarray(9), 9)).toBe(409);
		expect(await getJ(up.upload)).toEqual({ received: 8, file: null });
		const other = { ...USER, login: "someone-else@example.com" };
		expect(
			await code(svc.attachments.progress(other, agentId, up.upload, 0)),
		).toBe("not_found");
		const res = await put(up.upload, d.subarray(8), 8);
		expect(res.status).toBe(200);
		const saved = (await res.json()) as {
			received: number;
			file: { path: string };
		};
		expect(saved.received).toBe(d.length);
		expect(fs.readFileSync(saved.file.path)).toEqual(d);
		expect(await getJ(up.upload)).toEqual(saved);
	});
	test("a PUT repeated after its answer was lost answers the saved file", async () => {
		const d = B("saved once");
		const up = await up1("twice.txt", d);
		const a = (await (await put(up, d)).json()) as { file: { path: string } };
		const res = await put(up, d);
		expect(res.status).toBe(200);
		expect(((await res.json()) as { file: { path: string } }).file.path).toBe(
			a.file.path,
		);
	});
});

describe("@ files", () => {
	const pathsOf = async (id: string) =>
		(await svc.files.search(id, "")).items.map((h) => h.path);
	test("tracked and untracked files and folders, never ignored ones", async () => {
		fs.mkdirSync(join(repo, "src", "deep"), { recursive: true });
		fs.writeFileSync(join(repo, "src", "deep", "Composer.tsx"), "x");
		fs.writeFileSync(join(repo, "secret.env"), "x");
		const url = `/agents/${encodeURIComponent(agentId)}/files?q=compo`;
		const r = (await (await rig.api(url)).json()) as FileSearch;
		expect(r.available).toBe(true);
		expect(r.items[0]).toEqual({ path: "src/deep/Composer.tsx", kind: "file" });
		const all = await pathsOf(agentId);
		expect(all).toContain("a.txt");
		expect(all).toContain("src");
		expect(all).not.toContain("secret.env");
	});
	test("an agent in a subfolder sees paths relative to it; links out are dropped", async () => {
		await withTempDir("attach-out-", async (outside) => {
			fs.writeFileSync(join(outside, "x.txt"), "x");
			fs.mkdirSync(join(repo, "pkg"), { recursive: true });
			fs.writeFileSync(join(repo, "pkg", "inner.ts"), "x");
			fs.symlinkSync(outside, join(repo, "pkg", "out"));
			g(repo, "add", "-A");
			const sub = rig.seedAgent({ sessionId: "s-sub", cwd: join(repo, "pkg") });
			const paths = await pathsOf(sub.id);
			expect(paths).toContain("inner.ts");
			expect(paths.some((p) => p.startsWith("..") || p.includes("a.txt"))).toBe(
				false,
			);
			expect(paths.some((p) => p.startsWith("out/"))).toBe(false);
			expect(paths).not.toContain("out");
		});
	});
	test("a link to a file outside the folder is not listed", async () => {
		await withTempDir("attach-key-", async (outside) => {
			fs.writeFileSync(join(outside, "id_rsa"), "secret");
			fs.symlinkSync(join(outside, "id_rsa"), join(repo, "key"));
			fs.symlinkSync(join(repo, "a.txt"), join(repo, "inside-link"));
			g(repo, "add", "-A");
			const paths = (await searchMock()).items.map((h) => h.path);
			expect(paths).not.toContain("key");
			expect(paths).toContain("inside-link");
		});
	});
	test("no folder, or not a repo", async () => {
		await withTempDir("attach-plain-", async (cwd) => {
			const plain = rig.seedAgent({ sessionId: "s-plain", cwd, branch: null });
			const r = await svc.files.search(plain.id, "");
			expect(r).toMatchObject({ available: false, reason: "not_git" });
		});
	});
	test("a removed workspace has its own reason for browsing, search and file links", async () => {
		await withTempDir("attach-wt-", async (root) => {
			const cwd = join(root, "temporary-worktree");
			const files = new Files(() => ({ cwd }));
			const read = () => files.read("child", "README.md");
			const tree = () => files.tree("child", "");
			fs.mkdirSync(cwd);
			fs.writeFileSync(join(cwd, "README.md"), "workspace contents");
			expect(await read()).toMatchObject({ available: true });
			fs.rmSync(cwd, { recursive: true });
			const out = await Promise.all([
				tree(),
				files.search("child", "readme"),
				read(),
			]);
			expect(out.map((r) => r.reason)).toEqual(
				Array(3).fill("workspace_missing"),
			);
			fs.mkdirSync(cwd);
			expect(await tree()).toMatchObject({ available: true, entries: [] });
			expect(await read()).toMatchObject({ reason: "not_found" });
		});
	});
	test("git that times out is unavailable, not 'no repository'; a cut list says so", async () => {
		const fail = {
			ok: false,
			code: "timeout",
			message: "git took longer than 10 s and was stopped",
			exitCode: null,
			stdout: "",
			stderr: "",
		};
		const rSlow = await searchMock(async () => fail);
		expect(rSlow).toMatchObject({ available: false, reason: "unavailable" });
		const stdout = Array.from(
			{ length: MAX_PATHS + 5 },
			(_, i) => `f${i}.txt`,
		).join("\0");
		const many = async (cwd: string) => ({
			ok: true,
			stdout,
			stderr: "",
			root: fs.realpathSync(cwd),
		});
		const rBig = await searchMock(many, "f1");
		expect(rBig).toMatchObject({ available: true, truncated: true });
	});
	test("ranking: name beats folder, contiguous beats scattered", () => {
		const exp = [
			"web/composer.css",
			"web/src/components/Composer.tsx",
			"composer/readme.md",
			"c/o/m/p/o/s/e/r.txt",
		];
		const items = [exp[1]!, exp[2]!, exp[3]!, exp[0]!].map((path) => ({
			path,
			kind: "file" as const,
		}));
		const got = rankFiles(items, "composer").map((h) => h.path);
		expect(got).toEqual(exp);
		expect(rankFiles(items, "zzz")).toEqual([]);
	});
});

test("only the signed target and delivered message can publish and reopen a preview", async () => {
	const file = await wOk(await up1("proof.png", PNG, "image/png"), PNG);
	const key = attachedUploadId(file.path)!;
	const body = `Display the photo\n\n${attachedLine(file)}`;
	const now = Date.now();
	const m = (id: string, b = body): Message => ({
		id,
		threadId: "t_1",
		fromId: `user:${OWNER}`,
		fromName: "user",
		to: agentId,
		body: b,
		priority: "normal",
		replyTo: null,
		expectReply: false,
		createdAt: now,
	});
	const baseMsg = m("m_previewgrant");
	const ev: TranscriptEvent = {
		id: "event",
		ts: now,
		role: "user",
		kind: "text",
		text: body,
		pulsar: { sender: "operator", messageId: baseMsg.id },
	};
	const pv = new OutgoingPreviews(store);
	store.addMessage(baseMsg);
	const id = `outgoing:${baseMsg.id}:${key}`;
	const deliver = (messageId: string) =>
		store.setReceipt({
			messageId,
			agentId,
			agentName: "fixture",
			state: "delivered",
			via: "test",
			detail: null,
			updatedAt: now,
		});
	await pv.remember(agentId, "different-owner", baseMsg);
	await pv.remember("other-agent", OWNER, baseMsg);
	await pv.remember(
		agentId,
		OWNER,
		m("m_previewgrant", body.replace(file.path, `/etc/up_${key}-proof.png`)),
	);
	const q = "SELECT count(*) AS n FROM outgoing_previews WHERE message_id=?";
	expect(store.db.prepare(q).get(baseMsg.id)?.n).toBe(0);
	await pv.remember(agentId, OWNER, baseMsg);
	expect(await pv.read(agentId, id)).toBeNull();
	deliver(baseMsg.id);
	expect(pv.events(agentId, [ev])[0]?.images?.[0]?.id).toBe(id);
	const badEv = (over: Partial<TranscriptEvent>) =>
		expect(pv.events(agentId, [{ ...ev, ...over }])[0]?.images).toBeUndefined();
	badEv({ role: "assistant" });
	badEv({ text: body.replace(file.path, `/wrong/up_${key}-proof.png`) });
	badEv({ pulsar: { sender: "operator", messageId: "m_wrong" } });
	expect(await pv.read("other-agent", id)).toBeNull();
	const next = m("m_previewedit");
	store.addMessage(next);
	await pv.remember(agentId, OWNER, next);
	store.setMessageBody(next.id, "caption only");
	deliver(next.id);
	expect(store.outgoingPreviews(agentId, next.id)).toEqual([]);
	fs.rmSync(file.path);
	await withReopened(async (re) => {
		const d = await new OutgoingPreviews(re).read(agentId, id);
		expect(d?.data.equals(PNG)).toBe(true);
	});
});
