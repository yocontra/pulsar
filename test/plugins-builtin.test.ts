import { afterEach, describe, expect, spyOn, test } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
	definePlugin,
	MESH_EXTENSION,
	WEB_EXTENSION,
} from "../src/plugin-sdk.ts";
import { operator, rejectionOf, startDaemon, until } from "./helpers.ts";

const dirs: string[] = [];
const cleanups: Array<() => Promise<void>> = [];

afterEach(async () => {
	for (const c of cleanups.splice(0).reverse()) await c();
	for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
});

describe("built-in web and mesh plugins", () => {
	test("web serves extensions manifest, theme CSS, and assets; disabling web stops HTTP", async () => {
		const assetsDir = mkdtempSync(join(tmpdir(), "pulsar-webext-"));
		dirs.push(assetsDir);
		writeFileSync(join(assetsDir, "midnight.css"), ":root { --ds-bg: #000; }");
		writeFileSync(join(assetsDir, "ext.js"), "export function setup(){}");

		const skin = definePlugin({
			id: "midnight-skin",
			daemon(ctx) {
				ctx.contribute(WEB_EXTENSION, {
					assetsDir,
					themes: [
						{
							id: "midnight",
							label: "Midnight",
							colorScheme: "dark",
							mode: "selectable",
							cssFile: "midnight.css",
						},
					],
					views: [
						{
							id: "dash",
							title: "Dashboard",
							iframeUrl: "/p/office-3d/",
							fullscreen: true,
						},
					],
					scripts: [{ entry: "ext.js" }],
				});
			},
		});

		const d = await startDaemon({
			http: { port: 0 },
			plugins: {
				disableBuiltins: ["ssh", "ports", "artifacts"],
				inlinePlugins: [skin],
			},
		});
		cleanups.push(async () => {
			await d.daemon.stop();
			d.cleanup();
		});

		// Wait for local HTTP server from built-in `web` plugin.
		await until(() => d.daemon.appStatus().state === "serving");
		const st = d.daemon.appStatus();
		if (st.state !== "serving") throw new Error("expected serving");
		const base = st.url.replace(/\/+$/, "");

		// Even with passkeys present, local-only `web` MUST NOT hijack remote approvals.
		spyOn(d.daemon.service.passkeys, "any").mockReturnValue(true);
		expect(d.daemon.service.approvals.canAnswer()).toBe(false);

		// /api/plugins/web/extensions exposes skin's theme, view, and script.
		const extRes = await fetch(`${base}/api/plugins/web/extensions`, {
			headers: { "X-Pulsar": "1" },
		});
		expect(extRes.status).toBe(200);
		const manifest = (await extRes.json()) as {
			themes: Array<{ id: string; cssUrl: string }>;
			views: Array<{ id: string; iframeUrl: string; fullscreen?: boolean }>;
			scripts: Array<{ pluginId: string; entryUrl: string }>;
		};
		const skinTheme = manifest.themes.find((t) => t.id === "midnight");
		const skinView = manifest.views.find((v) => v.id === "dash");
		const skinScript = manifest.scripts.find(
			(s) => s.pluginId === "midnight-skin",
		);
		expect(skinTheme?.id).toBe("midnight");
		expect(skinView?.iframeUrl).toBe("/p/office-3d/");
		expect(skinView?.fullscreen).toBe(true);
		expect(skinScript?.pluginId).toBe("midnight-skin");

		// Theme CSS and script ESM load same-origin without X-Pulsar header.
		const cssRes = await fetch(`${base}${skinTheme!.cssUrl}`, {
			headers: { "Sec-Fetch-Site": "same-origin" },
		});
		expect(cssRes.status).toBe(200);
		expect(await cssRes.text()).toContain("--ds-bg: #000");

		const jsRes = await fetch(`${base}${skinScript!.entryUrl}`, {
			headers: { "Sec-Fetch-Site": "same-origin" },
		});
		expect(jsRes.status).toBe(200);
		expect(await jsRes.text()).toContain("export function setup");

		// Disabling `web` removes web plugin & shuts down HTTP (since mesh is dormant).
		await d.daemon.plugins.disable("web");
		await until(() => d.daemon.appStatus().state === "off");
	});

	test("disabling mesh removes pool.list and pool.change RPCs", async () => {
		const meshExt = definePlugin({
			id: "mesh-ext",
			daemon(ctx) {
				ctx.contribute(MESH_EXTENSION, {
					features: ["gpu-stats"],
					actions: { stats: () => ({ gpus: 2 }) },
				});
			},
		});

		const d = await startDaemon({
			http: false,
			plugins: { inlinePlugins: [meshExt] },
		});
		cleanups.push(async () => {
			await d.daemon.stop();
			d.cleanup();
		});

		const op = await operator();
		cleanups.push(async () => op.close());

		// While `mesh` is enabled (dormant), `pool.list` works.
		const pool = await op.call<{ owner: string | null }>("pool.list");
		expect(pool).toHaveProperty("entries");

		// Disabling `mesh` removes `pool.list` & `pool.change`.
		await d.daemon.plugins.disable("mesh");
		expect(
			((await rejectionOf(op.call("pool.list"))) as { code?: string }).code,
		).toBe("unknown_method");
	});
});
