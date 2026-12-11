import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { execFileSync } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { type ClientHttp2Session, connect } from "node:http2";
import { request as httpsRequest } from "node:https";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { brotliDecompressSync } from "node:zlib";
import { StaticIdentity } from "../src/http/identity.ts";
import { HttpTransport } from "../src/transport/http.ts";
import { createHttpRig, DEFAULT_OWNER as OWNER } from "./http-harness.ts";

let rig: Awaited<ReturnType<typeof createHttpRig>>;
let dir: string;
let authority: string;

beforeAll(async () => {
	dir = mkdtempSync(join(tmpdir(), "pulsar-h2-cert-"));
	execFileSync(
		"openssl",
		[
			"req",
			"-x509",
			"-newkey",
			"ec",
			"-pkeyopt",
			"ec_paramgen_curve:P-256",
			"-nodes",
			"-days",
			"1",
			"-subj",
			"/CN=localhost",
			"-addext",
			"subjectAltName=DNS:localhost",
			"-keyout",
			join(dir, "key.pem"),
			"-out",
			join(dir, "cert.pem"),
		],
		{ stdio: "ignore" },
	);
	rig = await createHttpRig({
		prefix: "h2",
		tempDir: true,
		node: "laptop",
		http: {
			tls: { cert: join(dir, "cert.pem"), key: join(dir, "key.pem") },
			publicName: "localhost",
			testing: { loopbackTls: true },
		},
	});
	for (let i = 0; i < 40; i++) rig.seedAgent({ sessionId: `s-${i}` });
	authority = `localhost:${rig.http.port}`;
});

afterAll(async () => {
	await rig.close();
	rmSync(dir, { recursive: true, force: true });
});

const openH2 = (port = rig.http.port) =>
	connect(`https://127.0.0.1:${port}`, {
		rejectUnauthorized: false,
		servername: "localhost",
	});

function h2Get(
	s: ClientHttp2Session,
	path: string,
	headers: Record<string, string> = {},
	includeHeader = true,
): Promise<{ status: number; headers: Record<string, unknown>; body: Buffer }> {
	return new Promise((ok, fail) => {
		const req = s.request({
			":path": path,
			":authority": authority,
			...(includeHeader ? { "x-pulsar": "1" } : {}),
			...headers,
		});
		const chunks: Buffer[] = [];
		let head: Record<string, unknown> = {};
		req.on("response", (h) => {
			head = h;
		});
		req.on("data", (c: Buffer) => chunks.push(c));
		req.on("end", () =>
			ok({
				status: Number(head[":status"]),
				headers: head,
				body: Buffer.concat(chunks),
			}),
		);
		req.on("error", fail);
		req.end();
	});
}

describe("HTTP/2 on TLS server", () => {
	test("multiplexing, authority/origin/header checks, brotli, SSE, ALPN HTTP/1.1, and fast close", async () => {
		const s = openH2();
		try {
			const hello = await h2Get(s, "/api/v1/hello");
			expect([
				hello.status,
				s.alpnProtocol,
				JSON.parse(hello.body.toString()).you?.login,
			]).toEqual([200, "h2", OWNER]);
			const many = await Promise.all(
				Array.from({ length: 10 }, () =>
					h2Get(s, "/api/v1/tree?group=machines"),
				),
			);
			expect(many.every((r) => r.status === 200)).toBe(true);

			expect(
				(await h2Get(s, "/api/v1/hello", { ":authority": "evil.example:1" }))
					.status,
			).toBe(421);
			expect(
				(await h2Get(s, "/api/v1/agents", { origin: "https://evil.example" }))
					.status,
			).toBe(403);
			expect(
				(await h2Get(s, "/api/v1/agents", { origin: `https://${authority}` }))
					.status,
			).toBe(200);
			expect((await h2Get(s, "/api/v1/agents", {}, false)).status).toBe(403);

			const br = await h2Get(s, "/api/v1/agents?limit=40", {
				"accept-encoding": "br",
			});
			expect([
				br.headers["content-encoding"],
				JSON.parse(brotliDecompressSync(br.body).toString()).total,
			]).toEqual(["br", 40]);

			const ev = s.request({
				":path": "/api/v1/events",
				":authority": authority,
				"x-pulsar": "1",
			});
			let sseText = "";
			ev.on("data", (c: Buffer) => {
				sseText += c.toString();
			});
			ev.on("error", () => {});
			ev.end();
			for (let i = 0; !sseText.includes("event: ready") && i < 250; i++)
				await new Promise((ok) => setTimeout(ok, 20));
			expect(sseText).toContain("event: ready");
		} finally {
			s.close();
		}

		const h1Status = await new Promise<number>((ok, fail) => {
			const req = httpsRequest(
				{
					host: "127.0.0.1",
					port: rig.http.port,
					path: "/api/v1/hello",
					servername: "localhost",
					rejectUnauthorized: false,
					headers: { host: authority, "x-pulsar": "1" },
				},
				(res) => {
					res.resume();
					ok(res.statusCode ?? 0);
				},
			);
			req.on("error", fail);
			req.end();
		});
		expect(h1Status).toBe(200);

		const t = new HttpTransport(rig.service, {
			identity: new StaticIdentity(OWNER, "laptop"),
			owner: OWNER,
			hosts: ["127.0.0.1"],
			port: 0,
			webRoot: null,
			tls: { cert: join(dir, "cert.pem"), key: join(dir, "key.pem") },
			publicName: "localhost",
			testing: { loopbackTls: true },
		});
		await t.listen();
		const s2 = openH2(t.port);
		s2.on("error", () => {});
		const req = s2.request({
			":path": "/api/v1/events",
			":authority": `localhost:${t.port}`,
			"x-pulsar": "1",
		});
		req.on("error", () => {});
		let got = false;
		req.on("data", () => {
			got = true;
		});
		req.end();
		for (let i = 0; !got && i < 250; i++)
			await new Promise((ok) => setTimeout(ok, 20));
		const t0 = Date.now();
		await t.close();
		expect(Date.now() - t0).toBeLessThan(2000);
	});
});
