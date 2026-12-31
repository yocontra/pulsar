import { afterEach, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { definePlugin } from "../src/plugin-sdk.ts";
import {
	buildPluginCsp,
	PluginHttpRegistry,
} from "../src/plugins/http-registry.ts";
import { EventBus } from "../src/service/events.ts";
import { startDaemon, until } from "./helpers.ts";

const dirs: string[] = [];
const cleanups: Array<() => Promise<void>> = [];

afterEach(async () => {
	for (const c of cleanups.splice(0).reverse()) await c();
	for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
});

function makeUiDir(
	name: string,
	html: string,
	files: Record<string, string | Buffer> = {},
) {
	const dir = mkdtempSync(join(tmpdir(), `pulsar-ui-${name}-`));
	dirs.push(dir);
	mkdirSync(join(dir, "assets"), { recursive: true });
	writeFileSync(join(dir, "index.html"), html);
	for (const [rel, body] of Object.entries(files)) {
		const full = join(dir, rel);
		mkdirSync(join(full, ".."), { recursive: true });
		writeFileSync(full, body);
	}
	return dir;
}

describe("buildPluginCsp", () => {
	test("allows safe additive directives and rejects unsafe tokens", () => {
		const csp = buildPluginCsp({
			scriptSrc: [
				"'self'",
				"'wasm-unsafe-eval'",
				"'unsafe-inline'",
				"'unsafe-eval'",
				"*",
			],
			workerSrc: ["'self'", "blob:"],
			connectSrc: ["'self'", "blob:", "data:"],
			baseUri: "'self'",
		});
		expect(csp).toContain("script-src 'self' 'wasm-unsafe-eval'");
		expect(csp).not.toContain("'unsafe-inline'");
		expect(csp).not.toContain("'unsafe-eval'");
		expect(csp).not.toContain(" *");
		expect(csp).toContain("worker-src 'self' blob:");
		expect(csp).toContain("connect-src 'self' blob: data:");
		expect(csp).toContain("base-uri 'self'");
		expect(csp).toContain("frame-ancestors 'self'");
		expect(csp).toContain("object-src 'none'");
	});
});

describe("plugin HTTP, SSE, UI, CSP, Range, and root switching", () => {
	test("serves /api/plugins/:id, SSE events, /p/:id with 3D MIME/Range/CSP, and switches /", async () => {
		const officeDir = makeUiDir(
			"office",
			"<!doctype html><html><head><title>Office 3D</title></head><body>office</body></html>",
			{
				"assets/scene.glb": Buffer.from("0123456789abcdef"),
				"assets/app.js": "console.log('office');",
			},
		);
		const altDir = makeUiDir(
			"alt",
			"<!doctype html><html><body>alt-root</body></html>",
		);

		const office = definePlugin({
			id: "office-3d",
			name: "3D Office",
			version: "1.2.3",
			daemon(ctx) {
				ctx.http.get("/ping", () => Response.json({ pong: true }));
				ctx.http.post("/emit", async (req) => {
					const data = await req.json();
					ctx.http.emit("tick", data);
					return Response.json({ ok: true });
				});
				ctx.http.ui({
					dir: officeDir,
					title: "3D Office",
					spa: true,
					rootCandidate: true,
					immutablePrefixes: ["/assets/"],
					csp: {
						scriptSrc: ["'self'", "'wasm-unsafe-eval'"],
						workerSrc: ["'self'", "blob:"],
						connectSrc: ["'self'", "blob:", "data:"],
						baseUri: "'self'",
					},
				});
			},
		});

		const alt = definePlugin({
			id: "alt-ui",
			name: "Alt UI",
			daemon(ctx) {
				ctx.http.ui({ dir: altDir, title: "Alt", rootCandidate: true });
			},
		});

		const d = await startDaemon({
			http: { port: 0 },
			plugins: {
				disableBuiltins: ["web", "mesh", "ssh", "ports", "artifacts"],
				inlinePlugins: [office, alt],
			},
		});
		cleanups.push(async () => {
			await d.daemon.stop();
			d.cleanup();
		});

		await until(() => d.daemon.appStatus().state === "serving");
		const st = d.daemon.appStatus();
		if (st.state !== "serving") throw new Error("expected serving");
		const base = st.url.replace(/\/+$/, "");

		// Local-only HTTP must NOT hijack remote approvals.
		expect(st.mode).toBe("local");

		// /api/v1/plugins listing
		const listRes = await fetch(`${base}/api/v1/plugins`, {
			headers: { "X-Pulsar": "1" },
		});
		expect(listRes.status).toBe(200);
		const listed = (await listRes.json()) as {
			rootUi: string | null;
			items: Array<{
				id: string;
				ui: { path: string; isRoot: boolean } | null;
			}>;
		};
		expect(listed.rootUi).toBe("office-3d");
		expect(listed.items.map((x) => x.id)).toEqual(["alt-ui", "office-3d"]);

		// /api/plugins/:id/ping
		const ping = await fetch(`${base}/api/plugins/office-3d/ping`, {
			headers: { "X-Pulsar": "1" },
		});
		expect(await ping.json()).toEqual({ pong: true });

		// Missing X-Pulsar header blocked on API
		const noHdr = await fetch(`${base}/api/plugins/office-3d/ping`);
		expect(noHdr.status).toBe(403);

		// Same-origin SSE works WITHOUT X-Pulsar header
		const ac = new AbortController();
		const sseRes = await fetch(`${base}/api/plugins/office-3d/events`, {
			headers: { "Sec-Fetch-Site": "same-origin" },
			signal: ac.signal,
		});
		expect(sseRes.status).toBe(200);
		const reader = sseRes.body!.getReader();
		const first = new TextDecoder().decode((await reader.read()).value);
		expect(first).toContain("event: ready");
		await fetch(`${base}/api/plugins/office-3d/emit`, {
			method: "POST",
			headers: { "X-Pulsar": "1", "Content-Type": "application/json" },
			body: JSON.stringify({ n: 42 }),
		});
		const next = new TextDecoder().decode((await reader.read()).value);
		expect(next).toContain("event: tick");
		expect(next).toContain('"n":42');
		ac.abort();

		// /p/office-3d redirects to /p/office-3d/
		const redir = await fetch(`${base}/p/office-3d`, { redirect: "manual" });
		expect(redir.status).toBe(302);
		expect(redir.headers.get("location")).toBe("/p/office-3d/");

		// /p/office-3d/ serves HTML with scoped CSP & SAMEORIGIN frame options
		const htmlRes = await fetch(`${base}/p/office-3d/`);
		expect(htmlRes.status).toBe(200);
		expect(htmlRes.headers.get("content-security-policy")).toContain(
			"'wasm-unsafe-eval'",
		);
		expect(htmlRes.headers.get("x-frame-options")).toBe("SAMEORIGIN");
		expect(await htmlRes.text()).toContain("Office 3D");

		// Dotted SPA route falls back when Accept includes text/html
		const spaRes = await fetch(`${base}/p/office-3d/agent/macbook.local`, {
			headers: { Accept: "text/html" },
		});
		expect(spaRes.status).toBe(200);
		expect(await spaRes.text()).toContain("Office 3D");

		// .glb MIME type + immutable cache + HTTP Range 206
		const glbRes = await fetch(`${base}/p/office-3d/assets/scene.glb`);
		expect(glbRes.headers.get("content-type")).toBe("model/gltf-binary");
		expect(glbRes.headers.get("cache-control")).toContain("immutable");
		const rangeRes = await fetch(`${base}/p/office-3d/assets/scene.glb`, {
			headers: { Range: "bytes=2-5" },
		});
		expect(rangeRes.status).toBe(206);
		expect(rangeRes.headers.get("content-range")).toBe("bytes 2-5/16");
		expect(await rangeRes.text()).toBe("2345");

		// Self-unregistering /sw.js for non-web root UI
		const swRes = await fetch(`${base}/sw.js`);
		expect(swRes.status).toBe(200);
		expect(await swRes.text()).toContain("unregister");

		// Switch root / live to alt-ui
		await d.daemon.plugins.setRootUi("alt-ui");
		const rootAlt = await fetch(`${base}/`);
		expect(await rootAlt.text()).toContain("alt-root");

		// Clear root UI (none) -> / returns 404 while /p/office-3d/ still works
		await d.daemon.plugins.setRootUi(null);
		expect((await fetch(`${base}/`)).status).toBe(404);
		expect((await fetch(`${base}/p/office-3d/`)).status).toBe(200);
	});
});

test("a plugin event stream that nobody reads is dropped before it fills memory", async () => {
	const events = new EventBus();
	const registry = new PluginHttpRegistry({ events });
	const stalled = registry.openSse("demo").getReader();
	const healthy = registry.openSse("demo").getReader();
	let read = 0;
	const reading = (async () => {
		for (;;) {
			const { done, value } = await healthy.read();
			if (done) return;
			read += value.length;
		}
	})();
	const chunk = "x".repeat(1024 * 1024);
	for (let i = 0; i < 40; i++) {
		events.emitPlugin("demo", "state", chunk);
		await Bun.sleep(1);
	}
	expect(registry.activeStreamCount).toBe(1);
	await expect(
		(async () => {
			while (!(await stalled.read()).done);
		})(),
	).rejects.toThrow("too slow");
	expect(read).toBeGreaterThan(39 * chunk.length);
	registry.closeAllStreams();
	await reading;
});
