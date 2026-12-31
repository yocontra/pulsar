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
const api = (path: string, init?: RequestInit) => rig.api(path, init);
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
	expect(names).toContain("shot.png");
	for (const hide of ["secret.env", "ignored", ".git"])
		expect(names).not.toContain(hide);

	expect(await service.files.tree(agentId, "ignored/qa")).toMatchObject({
		available: true,
		entries: [
			{ name: "compare.html", path: "ignored/qa/compare.html", kind: "file" },
		],
	});
	for (const p of ["../", "/etc", ".git", ".GIT"])
		expect(await service.files.tree(agentId, p)).toMatchObject({
			available: false,
		});

	const outside = tmpFolder();
	writeFileSync(join(outside, "id_rsa"), "secret");
	symlinkSync(outside, join(repo, "ignored", "out"));
	expect((await service.files.tree(agentId, "ignored/out")).available).toBe(
		false,
	);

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

test("content reads text/binary/PDF/PNG, blocks .git/escapes, guards secrets & checks queries", async () => {
	const read = async (path: string) => {
		const res = await api(
			`/agents/${encodeURIComponent(agentId)}/files/content?path=${encodeURIComponent(path)}`,
		);
		expect(res.status).toBe(200);
		return (await res.json()) as FileContent;
	};
	expect(await read("src/main.ts")).toMatchObject({
		kind: "text",
		repoPath: "src/main.ts",
		text: "export const x = 1;\n",
		hash: expect.stringMatching(/^[a-f0-9]{64}$/),
	});
	expect([
		(await read("bin.dat")).kind,
		(await read("logo.svg")).kind,
		(await read("big.log")).truncated,
	]).toEqual(["binary", "image", true]);

	const pdfData = "%PDF-1.7\n%fixture\n";
	writeFileSync(join(repo, "report.pdf"), pdfData);
	expect((await read("report.pdf")).kind).toBe("pdf");
	const rawImg = await api(
		`/agents/${encodeURIComponent(agentId)}/files/content?path=shot.png&raw=1`,
	);
	expect([
		rawImg.status,
		rawImg.headers.get("content-type"),
		rawImg.headers.get("x-content-type-options"),
		rawImg.headers.get("content-security-policy")?.includes("sandbox"),
	]).toEqual([200, "image/png", "nosniff", true]);
	const rawSvg = await api(
		`/agents/${encodeURIComponent(agentId)}/files/content?path=logo.svg&raw=1`,
	);
	expect([
		rawSvg.status,
		rawSvg.headers.get("content-type"),
		rawSvg.headers.get("x-content-type-options"),
		rawSvg.headers.get("content-security-policy")?.includes("sandbox"),
	]).toEqual([200, "image/svg+xml", "nosniff", true]);
	expect(
		(
			await api(
				`/agents/${encodeURIComponent(agentId)}/files/content?path=bin.dat&raw=1`,
			)
		).status,
	).toBe(415);
	const rawDl = await api(
		`/agents/${encodeURIComponent(agentId)}/files/content?path=bin.dat&raw=1&download=1`,
	);
	expect([
		rawDl.status,
		rawDl.headers.get("content-disposition"),
		rawDl.headers.get("x-content-type-options"),
	]).toEqual([200, 'attachment; filename="bin.dat"', "nosniff"]);
	for (const [name, header] of [
		[
			"Screenshot 2026-01-02 at 3.04.05\u202fPM.png",
			`attachment; filename="Screenshot 2026-01-02 at 3.04.05_PM.png"; filename*=UTF-8''Screenshot%202026-01-02%20at%203.04.05%E2%80%AFPM.png`,
		],
		[
			"報告 (1).txt",
			`attachment; filename="__ (1).txt"; filename*=UTF-8''%E5%A0%B1%E5%91%8A%20%281%29.txt`,
		],
	] as const) {
		writeFileSync(join(repo, name), "data");
		const res = await api(
			`/agents/${encodeURIComponent(agentId)}/files/content?path=${encodeURIComponent(name)}&raw=1&download=1`,
		);
		expect([res.status, res.headers.get("content-disposition")]).toEqual([
			200,
			header,
		]);
		expect(await res.text()).toBe("data");
	}
	const rangeRes = await api(
		`/agents/${encodeURIComponent(agentId)}/files/content?path=report.pdf&raw=1`,
		{ headers: { Range: "bytes=0-4" } },
	);
	expect([
		rangeRes.status,
		rangeRes.headers.get("accept-ranges"),
		rangeRes.headers.get("content-range"),
		await rangeRes.text(),
	]).toEqual([206, "bytes", `bytes 0-4/${pdfData.length}`, "%PDF-"]);
	const badRange = await api(
		`/agents/${encodeURIComponent(agentId)}/files/content?path=report.pdf&raw=1`,
		{ headers: { Range: "bytes=999-1000" } },
	);
	expect(badRange.status).toBe(416);

	const outside = tmpFolder();
	writeFileSync(join(outside, "id_rsa"), "secret");
	symlinkSync(join(outside, "id_rsa"), join(repo, "key"));
	symlinkSync(join(repo, ".git", "config"), join(repo, "gitcfg"));
	symlinkSync(join(repo, "a.txt"), join(repo, "inside-link"));
	expect([
		(await read(".git/config")).reason,
		(await read("../x")).reason,
		(await read("key")).available,
		(await read("gitcfg")).reason,
		(await read("inside-link")).text,
	]).toEqual(["refused", "not_found", false, "refused", "one\ntwo\nthree\n"]);

	writeFileSync(join(repo, ".env.local"), "TOKEN=abc\n");
	writeFileSync(join(repo, ".env.example"), "TOKEN=\n");
	symlinkSync(join(repo, ".env.local"), join(repo, "settings.txt"));
	expect([
		(await read(".env.local")).kind,
		(await read(".env.local")).text,
		(await read("settings.txt")).kind,
		(await read(".env.example")).kind,
		(
			(await (
				await api(
					`/agents/${encodeURIComponent(agentId)}/files/content?path=.env.local&reveal=1`,
				)
			).json()) as FileContent
		).text,
		looksSecret("tls/server.pem"),
		looksSecret("id_rsa.pub"),
	]).toEqual([
		"sensitive",
		undefined,
		"sensitive",
		"text",
		"TOKEN=abc\n",
		true,
		false,
	]);

	const sub = agentWith(join(repo, "src"), "s-sub");
	expect([
		await service.files.read(sub, "main.ts"),
		(await service.files.read(sub, "../a.txt")).available,
		(await api(`/agents/${encodeURIComponent(agentId)}/files/content`)).status,
	]).toMatchObject([{ path: "main.ts", repoPath: "src/main.ts" }, false, 400]);
});
