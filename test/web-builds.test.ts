import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import {
	mkdirSync,
	mkdtempSync,
	rmSync,
	symlinkSync,
	utimesSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { StaticIdentity } from "../src/http/identity.ts";
import {
	KEEP_BUILD_MS,
	KEEP_BUILDS,
	MAX_BUILDS,
	retainedBuilds,
} from "../src/paths.ts";
import { HttpTransport } from "../src/transport/http.ts";
import { IMMUTABLE, serveStatic } from "../src/transport/static.ts";
import { restoreEnv } from "./helpers.ts";
import { createHttpRig } from "./http-harness.ts";

const DAY = 24 * 60 * 60_000;
function webBuild(dir: string, files: Record<string, string>, at?: number) {
	const web = join(dir, "dist", "web");
	mkdirSync(web, { recursive: true });
	writeFileSync(join(dir, "dist", "cli.js"), "");
	for (const [p, text] of Object.entries(files)) {
		mkdirSync(join(web, p, ".."), { recursive: true });
		writeFileSync(join(web, p), text);
	}
	if (at !== undefined) utimesSync(dir, at / 1000, at / 1000);
	return web;
}

describe("serveStatic older builds & retainedBuilds", () => {
	let dir: string;
	let cur: string;
	let old: string;
	let older: string;
	beforeAll(() => {
		dir = mkdtempSync(join(tmpdir(), "pulsar-builds-"));
		cur = webBuild(join(dir, "b"), {
			"index.html": "<p>b</p>",
			"sw.js": "b",
			"_app/main.b.js": "b",
		});
		old = webBuild(join(dir, "a"), {
			"index.html": "<p>a</p>",
			"sw.js": "a",
			"boot.js": "a",
			"_app/main.a.js": "a",
			"_app/page.a.js": "a page",
			"_app/x.html": "<p>no</p>",
			"secret.txt": "secret",
		});
		older = webBuild(join(dir, "z"), {
			"_app/page.a.js": "older",
			"_app/z.css": "z",
		});
	});
	afterAll(() => rmSync(dir, { recursive: true, force: true }));

	const get = (path: string) => serveStatic(cur, path, {}, [old, older]);
	const body = (b: unknown) => Buffer.from(b as Uint8Array).toString();

	test("falls back only for hashed assets in _app; blocks traversal and root files", async () => {
		const page = await get("/_app/page.a.js");
		expect(page.status).toBe(200);
		expect(body(page.body)).toBe("a page");
		expect(page.headers["Cache-Control"]).toBe(IMMUTABLE);
		expect(page.headers["Content-Type"]).toStartWith("text/javascript");
		expect(body((await get("/_app/z.css")).body)).toBe("z");
		expect(body((await get("/_app/main.b.js")).body)).toBe("b");

		expect(body((await get("/")).body)).toBe("<p>b</p>");
		expect(body((await get("/sw.js")).body)).toBe("b");
		expect(body((await get("/_app/nope")).body)).toBe("<p>b</p>");
		for (const p of [
			"/boot.js",
			"/secret.txt",
			"/_app/x.html",
			"/_app/../secret.txt",
			"/_app/%2e%2e/secret.txt",
			"/_app/..%2fsecret.txt",
			"/_app/../../../a/dist/web/secret.txt",
			"/_app/gone.js",
		])
			expect((await get(p)).status).toBe(404);
		expect((await get("/_app/a%00.js")).status).toBe(400);
	});

	test("retainedBuilds keeps newest, recent 2-day builds, up to cap", async () => {
		const root = join(dir, "install");
		const now = Date.now();
		for (let i = 0; i < 15; i++)
			webBuild(join(root, `1.0.${i}`), {}, now - (10 + i) * DAY);
		writeFileSync(join(root, "notes.txt"), "");
		symlinkSync("1.0.0", join(root, "current"));
		webBuild(join(root, "2026-backup"), {}, now);
		symlinkSync("1.0.0", join(root, "3.0.0-local"));
		const oldOnly = await retainedBuilds(root, now);
		expect(oldOnly).toHaveLength(KEEP_BUILDS);
		expect(oldOnly[0]).toBe("1.0.0");
		expect(oldOnly).not.toContain("1.0.14");

		for (let i = 0; i < 35; i++)
			webBuild(
				join(root, `2.0.0-${String(i).padStart(2, "0")}`),
				{},
				now - i * 60_000,
			);
		const busy = await retainedBuilds(root, now);
		expect(busy).toHaveLength(MAX_BUILDS);
		expect(busy[0]).toBe("2.0.0-00");
		expect(busy.every((b) => b.startsWith("2.0.0-"))).toBe(true);
		expect(await retainedBuilds(root, now + KEEP_BUILD_MS + DAY)).toHaveLength(
			KEEP_BUILDS,
		);
		expect(await retainedBuilds(join(dir, "missing"), now)).toEqual([]);
	});
});

describe("daemon installed sibling assets", () => {
	let dir: string;
	let rig: Awaited<ReturnType<typeof createHttpRig>>;
	const saved = process.env.PULSAR_INSTALL_ROOT;

	beforeAll(async () => {
		dir = mkdtempSync(join(tmpdir(), "pulsar-installed-"));
		const install = join(dir, "install");
		const now = Date.now();
		webBuild(
			join(install, "2.0.0-old"),
			{ "index.html": "old", "_app/page.old.js": "old page" },
			now - 60_000,
		);
		webBuild(
			join(install, "1.0.0"),
			{ "_app/ancient.js": "ancient" },
			now - 30 * DAY,
		);
		for (let i = 0; i < KEEP_BUILDS; i++)
			webBuild(join(install, `1.5.${i}`), {}, now - (3 + i) * DAY);
		webBuild(
			join(install, "2.0.0-new"),
			{ "index.html": "new", "_app/main.new.js": "new" },
			now,
		);
		symlinkSync("2.0.0-new", join(install, "current"));
		process.env.PULSAR_INSTALL_ROOT = install;
		rig = await createHttpRig({
			db: join(dir, "pulsar.db"),
			node: "phone",
			http: { webRoot: join(install, "current", "dist", "web") },
		});
	});
	afterAll(async () => {
		restoreEnv("PULSAR_INSTALL_ROOT", saved);
		await rig.close();
		rmSync(dir, { recursive: true, force: true });
	});

	test("installed root serves sibling chunks; checkout serves own files only", async () => {
		const page = await fetch(`${rig.origin}/_app/page.old.js`);
		expect(page.status).toBe(200);
		expect(await page.text()).toBe("old page");
		expect(page.headers.get("cache-control")).toBe(IMMUTABLE);
		expect(await (await fetch(`${rig.origin}/`)).text()).toBe("new");
		expect(await (await fetch(`${rig.origin}/_app/main.new.js`)).text()).toBe(
			"new",
		);
		expect((await fetch(`${rig.origin}/_app/ancient.js`)).status).toBe(404);

		const checkout = webBuild(join(dir, "checkout"), { "index.html": "co" });
		const other = new HttpTransport(rig.service, {
			identity: new StaticIdentity("me@example.com", "phone"),
			owner: "me@example.com",
			hosts: ["127.0.0.1"],
			port: 0,
			webRoot: checkout,
		});
		await other.listen();
		try {
			expect(
				(await fetch(`http://127.0.0.1:${other.port}/_app/page.old.js`)).status,
			).toBe(404);
		} finally {
			await other.close();
		}
	});
});
