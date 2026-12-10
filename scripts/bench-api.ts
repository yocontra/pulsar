/**
 * HTTP API & static serving benchmark at 2,000 live agents.
 *
 * Run: bun scripts/bench-api.ts
 */
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { StaticIdentity } from "../src/http/identity.ts";
import { PulsarService } from "../src/service/index.ts";
import { Store } from "../src/store.ts";
import { HttpTransport } from "../src/transport/http.ts";
import { serveStatic } from "../src/transport/static.ts";

const dir = mkdtempSync(join(tmpdir(), "pulsar-bench-api-"));
try {
	const store = new Store(join(dir, "pulsar.db"));
	const service = new PulsarService({
		store,
		scan: false,
		machine: "studio",
		controls: {
			catalog: { home: () => join(dir, "home"), version: async () => null },
		},
	});
	store.db.exec("BEGIN");
	for (let i = 0; i < 2000; i++) {
		service.registry.upsert({
			harness: i % 3 === 0 ? "claude" : i % 3 === 1 ? "codex" : "omp",
			sessionId: `s${i}`,
			pid: null,
			cwd: `/repo/proj-${i % 20}`,
			project: `proj-${i % 20}`,
			branch: `feat-${i % 50}`,
			name: `agent-${i}`,
			role: "mcp",
			status: i % 5 === 0 ? "busy" : "idle",
			tags: [`role:${i % 4 === 0 ? "reviewer" : "worker"}`],
			meta: {},
			capabilities: ["acks"],
		});
	}
	store.db.exec("COMMIT");

	const http = new HttpTransport(service, {
		identity: new StaticIdentity("me@example.com", "studio"),
		owner: "me@example.com",
		hosts: ["127.0.0.1"],
		port: 0,
		webRoot: join(process.cwd(), "dist/web"),
	});
	await http.listen();
	const base = `http://127.0.0.1:${http.port}`;
	const H = { "X-Pulsar": "1" };

	const benchFetch = async (
		label: string,
		path: string,
		init?: RequestInit,
		n = 25,
	) => {
		const w = await fetch(`${base}${path}`, { headers: H, ...init });
		if (!w.ok) throw new Error(`${label} ${w.status}: ${await w.text()}`);
		await w.arrayBuffer();
		const t0 = performance.now();
		for (let i = 0; i < n; i++) {
			const r = await fetch(`${base}${path}`, { headers: H, ...init });
			await r.arrayBuffer();
		}
		console.log(
			`[HTTP 2000 agents] ${label.padEnd(32)} ${((performance.now() - t0) / n).toFixed(2)} ms`,
		);
	};

	await benchFetch("GET /api/v1/hello", "/api/v1/hello");
	await benchFetch(
		"GET /api/v1/bootstrap",
		"/api/v1/bootstrap?group=machines&sort=needs&limit=100&expand=default",
	);
	await benchFetch(
		"GET /api/v1/tree?expand=def",
		"/api/v1/tree?group=machines&sort=needs&limit=100&expand=default",
	);
	await benchFetch(
		"GET /api/v1/agents?limit=50",
		"/api/v1/agents?sort=attention&limit=50",
	);
	await benchFetch("GET /api/v1/facets", "/api/v1/facets");
	await benchFetch("GET /api/v1/attention", "/api/v1/attention");
	await benchFetch("GET /api/v1/recent", "/api/v1/recent");
	await benchFetch("GET /api/v1/rooms", "/api/v1/rooms");
	await benchFetch("GET /api/v1/lanes", "/api/v1/lanes");
	await benchFetch("POST /api/v1/send (dryRun)", "/api/v1/send", {
		method: "POST",
		headers: { ...H, "Content-Type": "application/json" },
		body: JSON.stringify({ to: "project=proj-0", body: "hi", dryRun: true }),
	});
	await benchFetch(
		"GET / (index.html)",
		"/",
		{ headers: { "Accept-Encoding": "br, gzip" } },
		50,
	);
	await http.close();
	service.stop();

	const webRoot = join(process.cwd(), "dist/web");
	await serveStatic(webRoot, "/index.html", { acceptEncoding: "br, gzip" });
	const tS0 = performance.now();
	for (let i = 0; i < 200; i++)
		await serveStatic(webRoot, "/index.html", { acceptEncoding: "br, gzip" });
	console.log(
		`[Static] index.html x200 avg:      ${((performance.now() - tS0) / 200).toFixed(4)} ms`,
	);

	// Immutable /_app/ asset
	const html = Buffer.from(
		(await serveStatic(webRoot, "/index.html")).body as Uint8Array,
	).toString("utf8");
	const match = /\/_app\/[^"']+\.js/.exec(html);
	if (match) {
		await serveStatic(webRoot, match[0], { acceptEncoding: "br, gzip" });
		const tS1 = performance.now();
		for (let i = 0; i < 500; i++)
			await serveStatic(webRoot, match[0], { acceptEncoding: "br, gzip" });
		console.log(
			`[Static] immutable _app.js x500:  ${((performance.now() - tS1) / 500).toFixed(4)} ms`,
		);
	}
} finally {
	rmSync(dir, { recursive: true, force: true });
}
