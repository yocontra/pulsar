import { afterAll, beforeAll, expect, test } from "bun:test";
import { mkdirSync, symlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { FileContent, FileTree } from "../src/http/wire.ts";
import { looksSecret, TEXT_MAX } from "../src/service/files.ts";
import type { PulsarService } from "../src/service/index.ts";
import { cleanupRepos, gitRepo, tmpFolder } from "./git-repo.ts";
import { createHttpRig } from "./http-harness.ts";

const PNG = Buffer.concat([
	Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
	Buffer.alloc(64, 7),
]);
let rig: Awaited<ReturnType<typeof createHttpRig>>;
let service: PulsarService;
let repo: string;
let agentId: string;
const api = (path: string) => rig.api(path);
const agentWith = (cwd: string | null, sessionId: string) =>
	rig.seedAgent({ cwd, sessionId }).id;

beforeAll(async () => {
	rig = await createHttpRig({
		prefix: "viewer",
		tempDir: true,
		http: { hub: { coalesceMs: 60_000 } },
	});
	service = rig.service;
	repo = gitRepo();
	mkdirSync(join(repo, "src", "deep"), { recursive: true });
	writeFileSync(join(repo, "src", "main.ts"), "export const x = 1;\n");
	writeFileSync(join(repo, "src", "deep", "util.ts"), "// util\n");
	writeFileSync(join(repo, "secret.env"), "TOKEN=1\n");
	mkdirSync(join(repo, "ignored", "qa"), { recursive: true });
	writeFileSync(join(repo, "ignored", "qa", "compare.html"), "<p>hi</p>\n");
	writeFileSync(join(repo, "shot.png"), PNG);
	writeFileSync(join(repo, "logo.svg"), "<svg><script>x</script></svg>");
	writeFileSync(join(repo, "latin1.txt"), Buffer.from([0x63, 0x61, 0xe9]));
	writeFileSync(join(repo, "big.log"), "a".repeat(TEXT_MAX + 10));
	agentId = agentWith(repo, "s-viewer");
});
afterAll(async () => {
	await rig.close();
	cleanupRepos();
});

test("tree lists folders first, reads ignored dirs, blocks .git/escapes & supports plain/no-cwd", async () => {
	const res = await api(`/agents/${encodeURIComponent(agentId)}/files/tree`);
	expect(res.status).toBe(200);
	const t = (await res.json()) as FileTree;
	const names = t.entries.map((e) => e.name);
	expect([t.available, names.slice(0, 1)]).toEqual([true, ["src"]]);
	expect(names).toContain("a.txt");
	expect(names).toContain("shot.png");
	for (const hide of ["secret.env", "ignored", ".git"])
		expect(names).not.toContain(hide);

	expect((await service.files.tree(agentId, "src")).entries).toEqual([
		{ name: "deep", path: "src/deep", kind: "dir" },
		{ name: "main.ts", path: "src/main.ts", kind: "file" },
	]);
	expect(await service.files.tree(agentId, "ignored/qa")).toMatchObject({
		available: true,
		entries: [
			{ name: "compare.html", path: "ignored/qa/compare.html", kind: "file" },
		],
	});

	for (const p of ["../", "/etc", "src/../..", ".git", ".GIT", "src/./deep"])
		expect(await service.files.tree(agentId, p)).toMatchObject({
			available: false,
		});
	const outside = tmpFolder();
	writeFileSync(join(outside, "id_rsa"), "secret");
	symlinkSync(outside, join(repo, "ignored", "out"));
	symlinkSync(join(repo, ".git"), join(repo, "ignored", "gitdir"));
	expect((await service.files.tree(agentId, "ignored/out")).available).toBe(
		false,
	);
	expect((await service.files.tree(agentId, "ignored/gitdir")).available).toBe(
		false,
	);
	expect(
		(await service.files.tree(agentId, "ignored")).entries.map((e) => e.name),
	).toEqual(["qa"]);

	const plain = tmpFolder();
	writeFileSync(join(plain, "notes.md"), "# hi\n");
	expect(
		(await service.files.tree(agentWith(plain, "s-plain"), "")).entries.map(
			(e) => e.name,
		),
	).toEqual(["notes.md"]);
	expect(
		await service.files.tree(agentWith(null, "s-nocwd"), ""),
	).toMatchObject({ available: false, reason: "no_cwd" });
});

test("content reads text/ignored/binary/PDF/PNG, blocks .git/escapes, guards secrets & checks queries", async () => {
	const read = async (path: string) => {
		const res = await api(
			`/agents/${encodeURIComponent(agentId)}/files/content?path=${encodeURIComponent(path)}`,
		);
		expect(res.status).toBe(200);
		return (await res.json()) as FileContent;
	};
	expect(await read("src/main.ts")).toEqual({
		agent: agentId,
		path: "src/main.ts",
		available: true,
		size: 20,
		repoPath: "src/main.ts",
		kind: "text",
		text: "export const x = 1;\n",
		hash: expect.stringMatching(/^[a-f0-9]{64}$/),
	});
	expect(await read("ignored/qa/compare.html")).toMatchObject({
		kind: "text",
		text: "<p>hi</p>\n",
	});
	expect([
		(await read("bin.dat")).kind,
		(await read("latin1.txt")).kind,
		(await read("logo.svg")).kind,
	]).toEqual(["binary", "binary", "text"]);
	const big = await read("big.log");
	expect([big.kind, big.truncated, big.text?.length]).toEqual([
		"text",
		true,
		TEXT_MAX,
	]);

	const pdfData = "%PDF-1.7\n%fixture\n";
	writeFileSync(join(repo, "report.pdf"), pdfData);
	expect(await read("report.pdf")).toMatchObject({
		kind: "pdf",
		mediaType: "application/pdf",
	});
	const rawPdf = await api(
		`/agents/${encodeURIComponent(agentId)}/files/content?path=report.pdf&raw=1`,
	);
	expect([
		rawPdf.headers.get("content-type")?.includes("application/pdf"),
		await rawPdf.text(),
	]).toEqual([true, pdfData]);

	expect(await read("shot.png")).toMatchObject({
		kind: "image",
		mediaType: "image/png",
	});
	const rawImg = await api(
		`/agents/${encodeURIComponent(agentId)}/files/content?path=shot.png&raw=1`,
	);
	expect([
		rawImg.status,
		rawImg.headers.get("content-type"),
		rawImg.headers.get("x-content-type-options"),
		rawImg.headers.get("content-security-policy")?.includes("sandbox"),
	]).toEqual([200, "image/png", "nosniff", true]);
	expect(Buffer.from(await rawImg.arrayBuffer()).equals(PNG)).toBe(true);
	expect(
		(
			await api(
				`/agents/${encodeURIComponent(agentId)}/files/content?path=logo.svg&raw=1`,
			)
		).status,
	).toBe(415);

	expect(await read(".git/config")).toMatchObject({
		available: false,
		reason: "refused",
	});
	expect((await read("src")).reason).toBe("not_file");
	for (const p of ["../x", "/etc/passwd", "a/../../x", "nope.txt"])
		expect((await read(p)).reason).toBe("not_found");
	const outside = tmpFolder();
	writeFileSync(join(outside, "id_rsa"), "secret");
	symlinkSync(join(outside, "id_rsa"), join(repo, "key"));
	symlinkSync(join(repo, ".git", "config"), join(repo, "gitcfg"));
	symlinkSync(join(repo, "a.txt"), join(repo, "inside-link"));
	expect([
		(await read("key")).available,
		(await read("gitcfg")).reason,
		(await read("inside-link")).text,
	]).toEqual([false, "refused", "one\ntwo\nthree\n"]);
	for (const gPath of [".GIT/config", ".Git/HEAD", "ignored/gitdir/config"])
		expect((await read(gPath)).available).toBe(false);

	writeFileSync(join(repo, ".env.local"), "TOKEN=abc\n");
	writeFileSync(join(repo, ".env.example"), "TOKEN=\n");
	symlinkSync(join(repo, ".env.local"), join(repo, "settings.txt"));
	const hidden = await read(".env.local");
	expect([
		hidden.available,
		hidden.kind,
		hidden.text,
		(await read("settings.txt")).kind,
		(await read(".env.example")).kind,
	]).toEqual([true, "sensitive", undefined, "sensitive", "text"]);
	expect(
		(
			(await (
				await api(
					`/agents/${encodeURIComponent(agentId)}/files/content?path=.env.local&reveal=1`,
				)
			).json()) as FileContent
		).text,
	).toBe("TOKEN=abc\n");
	for (const s of [
		".env",
		"app/.env.production",
		"tls/server.pem",
		"a.key",
		"id_rsa",
		"id_ed25519",
		".npmrc",
		"credentials.json",
		".git-credentials",
	])
		expect(looksSecret(s)).toBe(true);
	for (const ns of [
		".env.example",
		"id_rsa.pub",
		"src/env.ts",
		"keyboard.ts",
		"README.md",
		"docs/credentials-guide.md.sample",
	])
		expect(looksSecret(ns)).toBe(false);

	const sub = agentWith(join(repo, "src"), "s-sub");
	expect(await service.files.read(sub, "main.ts")).toMatchObject({
		path: "main.ts",
		repoPath: "src/main.ts",
	});
	expect((await service.files.read(sub, "../a.txt")).available).toBe(false);
	const plain = tmpFolder();
	writeFileSync(join(plain, "notes.md"), "# hi\n");
	expect(
		await service.files.read(agentWith(plain, "s-plain2"), "notes.md"),
	).toMatchObject({ kind: "text", repoPath: null });

	expect((await api("/agents/nope/files/content?path=a.txt")).status).toBe(404);
	expect(
		(await api(`/agents/${encodeURIComponent(agentId)}/files/content`)).status,
	).toBe(400);
});
