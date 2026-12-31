import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { createHash } from "node:crypto";
import {
	chmodSync,
	readFileSync,
	statSync,
	symlinkSync,
	writeFileSync,
} from "node:fs";
import { join } from "node:path";
import type { FileContent, FileWriteResult } from "../src/http/wire.ts";
import { RpcError } from "../src/rpc.ts";
import { Files, fileWriteParams } from "../src/service/files.ts";
import type { PulsarService } from "../src/service/index.ts";
import { cleanupRepos, gitRepo, tmpFolder } from "./git-repo.ts";
import { errorCodeOf as rpcCode } from "./helpers.ts";
import { createHttpRig, DEFAULT_OWNER as OWNER } from "./http-harness.ts";

const sha = (s: string) => createHash("sha256").update(s, "utf8").digest("hex");

let rig: Awaited<ReturnType<typeof createHttpRig>>;
let service: PulsarService;
let base: string;
let repo: string;
let outsideDir: string;
let agentId: string;
let files: Files;
let sessionToken: string;

beforeAll(async () => {
	rig = await createHttpRig({
		prefix: "file-write",
		tempDir: true,
		http: { hub: { coalesceMs: 60_000 } },
	});
	service = rig.service;
	base = rig.base;
	sessionToken = service.userSessions.issue(OWNER, "test-cli", {
		node: "phone",
		nodeId: "dev",
		pulsarNode: false,
	}).token;

	repo = gitRepo();
	outsideDir = tmpFolder();
	writeFileSync(join(repo, "app.ts"), "export const v = 1;\n");
	chmodSync(join(repo, "app.ts"), 0o640);
	writeFileSync(join(repo, ".env.local"), "SECRET=abc\n");
	writeFileSync(join(outsideDir, "outside.txt"), "external\n");
	symlinkSync(join(outsideDir, "outside.txt"), join(repo, "escape-link.txt"));

	agentId = rig.seedAgent({ sessionId: "s-write", cwd: repo }).id;
	files = new Files(async (id) => (id === agentId ? { cwd: repo } : undefined));
});

afterAll(async () => {
	await rig.close();
	cleanupRepos();
});

describe("Files.write and HTTP /files/write", () => {
	test("validates params, writes atomically preserving mode, and guards hash & security boundaries", async () => {
		for (const bad of [
			null,
			{ path: "", content: "x" },
			{ path: "app.ts", content: "bad\0byte" },
		])
			expect(() => fileWriteParams(bad)).toThrow(RpcError);

		const initialMode = statSync(join(repo, "app.ts")).mode & 0o777;
		const initial = await files.read(agentId, "app.ts");
		const nextText = "export const v = 2;\n";
		const w = (
			content: string,
			expectedHash: string,
			extra: Record<string, unknown> = {},
		) =>
			files.write(agentId, { path: "app.ts", content, expectedHash, ...extra });
		expect(await w(nextText, initial.hash!)).toMatchObject({
			path: "app.ts",
			hash: sha(nextText),
			size: Buffer.byteLength(nextText, "utf8"),
		});
		expect([
			readFileSync(join(repo, "app.ts"), "utf8"),
			statSync(join(repo, "app.ts")).mode & 0o777,
			await rpcCode(w("export const v = 3;\n", "0".repeat(64))),
			(await w("export const v = 3;\n", "0".repeat(64), { force: true })).hash,
		]).toEqual([
			nextText,
			initialMode,
			"conflict",
			sha("export const v = 3;\n"),
		]);

		for (const [path, content, code] of [
			[".git/config", "bad", "forbidden"],
			[".env.local", "SECRET=2\n", "forbidden"],
			["../outside.txt", "x", "bad_request"],
			["escape-link.txt", "x", "not_found"],
			["does-not-exist.ts", "x", "not_found"],
		] as const)
			expect(await rpcCode(files.write(agentId, { path, content }))).toBe(code);
		expect(readFileSync(join(outsideDir, "outside.txt"), "utf8")).toBe(
			"external\n",
		);
	});

	test("an edit keeps the byte order mark of a file", async () => {
		const file = join(repo, "report.csv");
		writeFileSync(file, "\ufeffnaïve,1\n");
		const read = await files.read(agentId, "report.csv");
		const saved = await files.write(agentId, {
			path: "report.csv",
			content: read.text!.replace("1", "2"),
			expectedHash: read.hash!,
		});
		expect(readFileSync(file, "utf8")).toBe("\ufeffnaïve,2\n");
		expect(saved).toMatchObject({
			hash: sha("\ufeffnaïve,2\n"),
			size: statSync(file).size,
		});
	});

	test("HTTP enforces passkey session and optimistic hash concurrency", async () => {
		const enc = encodeURIComponent(agentId);
		const readBody = (await (
			await fetch(`${base}/api/v1/agents/${enc}/files/content?path=app.ts`, {
				headers: { "X-Pulsar": "1" },
			})
		).json()) as FileContent;
		expect(readBody.hash).toMatch(/^[a-f0-9]{64}$/);

		const post = (body: object, auth = true) =>
			fetch(`${base}/api/v1/agents/${enc}/files/write`, {
				method: "POST",
				headers: {
					"Content-Type": "application/json",
					"X-Pulsar": "1",
					...(auth && { Authorization: `Bearer ${sessionToken}` }),
				},
				body: JSON.stringify({ path: "app.ts", ...body }),
			});
		const v11 = "export const v = 11;\n",
			v12 = "export const v = 12;\n";
		const ok = await post({ content: v11, expectedHash: readBody.hash });
		expect([
			(await post({ content: "x\n", expectedHash: readBody.hash }, false))
				.status,
			ok.status,
			((await ok.json()) as FileWriteResult).hash,
			(await post({ content: v12, expectedHash: readBody.hash })).status,
			(await post({ content: v12, expectedHash: readBody.hash, force: true }))
				.status,
			readFileSync(join(repo, "app.ts"), "utf8"),
		]).toEqual([401, 200, sha(v11), 409, 200, v12]);
	});
});
