import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { createHash } from "node:crypto";
import {
	chmodSync,
	mkdtempSync,
	readFileSync,
	rmSync,
	statSync,
	symlinkSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { StaticIdentity } from "../src/http/identity.ts";
import type { FileContent, FileWriteResult } from "../src/http/wire.ts";
import { RpcError } from "../src/rpc.ts";
import { Files, fileWriteParams } from "../src/service/files.ts";
import { PulsarService } from "../src/service/index.ts";
import { Store } from "../src/store.ts";
import { HttpTransport } from "../src/transport/http.ts";
import { cleanupRepos, gitRepo, tmpFolder } from "./git-repo.ts";

const OWNER = "me@example.com";
const sha = (s: string) => createHash("sha256").update(s, "utf8").digest("hex");

let dir: string;
let store: Store;
let service: PulsarService;
let http: HttpTransport;
let base: string;
let repo: string;
let outsideDir: string;
let agentId: string;
let files: Files;
let sessionToken: string;

beforeAll(async () => {
	dir = mkdtempSync(join(tmpdir(), "pulsar-file-write-"));
	store = new Store(join(dir, "pulsar.db"));
	service = new PulsarService({ store, scan: false, machine: "studio" });
	http = new HttpTransport(service, {
		identity: new StaticIdentity(OWNER, "phone"),
		owner: OWNER,
		hosts: ["127.0.0.1"],
		port: 0,
		webRoot: null,
		hub: { coalesceMs: 60_000 },
	});
	await http.listen();
	base = `http://127.0.0.1:${http.port}`;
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

	const agent = service.registry.upsert({
		harness: "pi",
		sessionId: "s-write",
		pid: null,
		cwd: repo,
		project: "demo",
		branch: "main",
		tags: [],
		meta: {},
		registered: false,
	});
	agentId = agent.id;
	files = new Files(async (id) => (id === agentId ? { cwd: repo } : undefined));
});

afterAll(async () => {
	service.stop();
	await http.close();
	store.close();
	rmSync(dir, { recursive: true, force: true });
	cleanupRepos();
});

async function rpcCode(p: Promise<unknown>): Promise<string> {
	try {
		await p;
		return "ok";
	} catch (e) {
		return e instanceof RpcError ? e.code : String(e);
	}
}

describe("Files.write and fileWriteParams", () => {
	test("fileWriteParams rejects invalid payloads", () => {
		expect(() => fileWriteParams(null)).toThrow(RpcError);
		expect(() => fileWriteParams({ path: "", content: "x" })).toThrow(RpcError);
		expect(() =>
			fileWriteParams({ path: "app.ts", content: "bad\0byte" }),
		).toThrow(RpcError);
	});

	test("read returns SHA-256 hash and write updates file atomically preserving mode", async () => {
		const initial = await files.read(agentId, "app.ts");
		expect(initial.available).toBe(true);
		expect(initial.kind).toBe("text");
		expect(initial.hash).toBe(sha("export const v = 1;\n"));

		const nextText = "export const v = 2;\n";
		const saved = await files.write(agentId, {
			path: "app.ts",
			content: nextText,
			expectedHash: initial.hash,
		});
		expect(saved.path).toBe("app.ts");
		expect(saved.hash).toBe(sha(nextText));
		expect(saved.size).toBe(Buffer.byteLength(nextText, "utf8"));
		expect(readFileSync(join(repo, "app.ts"), "utf8")).toBe(nextText);
		expect(statSync(join(repo, "app.ts")).mode & 0o777).toBe(0o640);
	});

	test("expectedHash mismatch rejects with conflict unless force is true", async () => {
		const current = await files.read(agentId, "app.ts");
		const code = await rpcCode(
			files.write(agentId, {
				path: "app.ts",
				content: "export const v = 3;\n",
				expectedHash: "0".repeat(64),
			}),
		);
		expect(code).toBe("conflict");

		const forced = await files.write(agentId, {
			path: "app.ts",
			content: "export const v = 3;\n",
			expectedHash:
				current.hash === "0".repeat(64) ? "1".repeat(64) : "0".repeat(64),
			force: true,
		});
		expect(forced.hash).toBe(sha("export const v = 3;\n"));
	});

	test("security guards block .git, .env, traversal, symlinks outside repo, and missing files", async () => {
		expect(
			await rpcCode(
				files.write(agentId, { path: ".git/config", content: "bad" }),
			),
		).toBe("forbidden");
		expect(
			await rpcCode(
				files.write(agentId, { path: ".env.local", content: "SECRET=2\n" }),
			),
		).toBe("forbidden");
		expect(
			await rpcCode(
				files.write(agentId, { path: "../outside.txt", content: "x" }),
			),
		).toBe("bad_request");
		expect(
			await rpcCode(
				files.write(agentId, { path: "escape-link.txt", content: "x" }),
			),
		).toBe("not_found");
		expect(readFileSync(join(outsideDir, "outside.txt"), "utf8")).toBe(
			"external\n",
		);
		expect(
			await rpcCode(
				files.write(agentId, { path: "does-not-exist.ts", content: "x" }),
			),
		).toBe("not_found");
	});
});

describe("HTTP /agents/:id/files/write", () => {
	test("enforces passkey session and optimistic hash concurrency over HTTP", async () => {
		const readRes = await fetch(
			`${base}/api/v1/agents/${encodeURIComponent(agentId)}/files/content?path=app.ts`,
			{ headers: { "X-Pulsar": "1" } },
		);
		expect(readRes.status).toBe(200);
		const readBody = (await readRes.json()) as FileContent;
		expect(readBody.hash).toMatch(/^[a-f0-9]{64}$/);

		// Unauthenticated write is refused with 401 session_required.
		const unauth = await fetch(
			`${base}/api/v1/agents/${encodeURIComponent(agentId)}/files/write`,
			{
				method: "POST",
				headers: { "Content-Type": "application/json", "X-Pulsar": "1" },
				body: JSON.stringify({
					path: "app.ts",
					content: "export const v = 10;\n",
					expectedHash: readBody.hash,
				}),
			},
		);
		expect(unauth.status).toBe(401);

		// Authenticated write with matching hash succeeds.
		const okRes = await fetch(
			`${base}/api/v1/agents/${encodeURIComponent(agentId)}/files/write`,
			{
				method: "POST",
				headers: {
					"Content-Type": "application/json",
					"X-Pulsar": "1",
					Authorization: `Bearer ${sessionToken}`,
				},
				body: JSON.stringify({
					path: "app.ts",
					content: "export const v = 11;\n",
					expectedHash: readBody.hash,
				}),
			},
		);
		expect(okRes.status).toBe(200);
		const saved = (await okRes.json()) as FileWriteResult;
		expect(saved.hash).toBe(sha("export const v = 11;\n"));

		// Reusing stale hash fails with 409 conflict.
		const conflict = await fetch(
			`${base}/api/v1/agents/${encodeURIComponent(agentId)}/files/write`,
			{
				method: "POST",
				headers: {
					"Content-Type": "application/json",
					"X-Pulsar": "1",
					Authorization: `Bearer ${sessionToken}`,
				},
				body: JSON.stringify({
					path: "app.ts",
					content: "export const v = 12;\n",
					expectedHash: readBody.hash,
				}),
			},
		);
		expect(conflict.status).toBe(409);

		// force: true overwrites cleanly.
		const forced = await fetch(
			`${base}/api/v1/agents/${encodeURIComponent(agentId)}/files/write`,
			{
				method: "POST",
				headers: {
					"Content-Type": "application/json",
					"X-Pulsar": "1",
					Authorization: `Bearer ${sessionToken}`,
				},
				body: JSON.stringify({
					path: "app.ts",
					content: "export const v = 12;\n",
					expectedHash: readBody.hash,
					force: true,
				}),
			},
		);
		expect(forced.status).toBe(200);
		expect(readFileSync(join(repo, "app.ts"), "utf8")).toBe(
			"export const v = 12;\n",
		);
	});
});
