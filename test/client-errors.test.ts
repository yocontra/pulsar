import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import {
	type ClientErrorReport,
	ClientErrors,
	clientErrorLine,
	clientErrorNote,
	KEEP,
	PER_MINUTE,
} from "../src/diagnostics/client-errors.ts";
import { parseClientError } from "../src/diagnostics/client-errors-schema.ts";
import { flushLog } from "../src/log.ts";
import { restoreEnv } from "./helpers.ts";
import { createHttpRig } from "./http-harness.ts";

const report = (over: Partial<ClientErrorReport> = {}): ClientErrorReport => ({
	kind: "chunk",
	build: "abc123def456",
	urls: ["https://studio.example.ts.net/_app/UsageView.Bx3k.js"],
	error: { name: "TypeError", message: "Importing a module script failed." },
	sw: {
		controller: "0123456789ab",
		state: "active",
		caches: ["pulsar-shell-0123456789ab"],
		failed: ["/_app/UsageView.Bx3k.js 404"],
	},
	online: true,
	standalone: true,
	ua: "Mozilla/5.0 (iPhone; CPU iPhone OS 26_1 like Mac OS X)",
	route: "/usage",
	reloaded: false,
	at: 1_700_000_000_000,
	...over,
});

describe("client-errors schema, aggregation, log & HTTP endpoint", () => {
	test("parseClientError validates full report and rejects invalid payloads", () => {
		expect(parseClientError(JSON.stringify(report()))).toEqual(report());
		for (const bad of [
			{ ...report(), draft: "hello" },
			{ ...report(), kind: "other" },
			{ ...report(), build: "x".repeat(65) },
			{ ...report(), urls: Array(6).fill("/_app/a.js") },
			{ ...report(), error: { name: "E", message: "m".repeat(501) } },
			{ ...report(), sw: { ...report().sw, token: "t" } },
			{ ...report(), online: "yes" },
		])
			expect(parseClientError(JSON.stringify(bad))).toBeNull();
		expect(parseClientError("not json")).toBeNull();
		expect(parseClientError(" ".repeat(9000))).toBeNull();
	});

	test("ClientErrors rate-limits, caps history, groups by build/url & formats log/doctor note", () => {
		let now = 0;
		const c = new ClientErrors(() => now);
		for (let i = 0; i < PER_MINUTE; i++) expect(c.add(report())).toBe(true);
		expect(c.add(report())).toBe(false);
		expect(c.summary().dropped).toBe(1);
		now += 60_000;
		expect(c.add(report())).toBe(true);
		for (let m = 0; m < 3; m++) {
			now += 60_000;
			for (let i = 0; i < PER_MINUTE; i++) c.add(report({ build: `b${m}` }));
		}
		expect(c.recent()).toHaveLength(KEEP);

		const grouped = new ClientErrors(() => 5000);
		grouped.add(report());
		grouped.add(report({ build: "fff000fff000", urls: [] }));
		grouped.add(report({ urls: [], sw: { ...report().sw, failed: [] } }));
		expect(grouped.summary()).toMatchObject({
			byBuild: { abc123def456: 2, fff000fff000: 1 },
			byUrl: { "/_app/UsageView.Bx3k.js": 2, "(unknown file)": 1 },
			last: { receivedAt: 5000 },
		});

		const line = clientErrorLine(
			report({
				error: { name: "TypeError", message: "bad\nline\u2028two" },
				route: "/a/claude:x",
			}),
		);
		expect(line).not.toMatch(/[\n\r\u2028]/);
		expect(line).toStartWith("client load error: kind=chunk");
		for (const part of [
			"build=abc123def456",
			"sw=0123456789ab/active",
			"url=/_app/UsageView.Bx3k.js",
			"err=TypeError: bad line two",
			"route=/a/claude:x",
			"standalone=true",
			"ua=Mozilla/5.0 (iPhone",
		])
			expect(line).toContain(part);

		expect(clientErrorNote(undefined)).toBeNull();
		expect(clientErrorNote(new ClientErrors().summary())).toBeNull();
		const noted = new ClientErrors(() => 1000);
		noted.add(report());
		noted.add(report());
		noted.add(report({ build: "fff000fff000", kind: "boot" }));
		expect(clientErrorNote(noted.summary(), 121_000)).toMatchObject({
			text: "recent app load errors: 3 report(s); by build: abc123def456: 2, fff000fff000: 1; by file: /_app/UsageView.Bx3k.js: 3; last 2 min ago: boot, TypeError: Importing a module script failed.",
			fix: expect.stringContaining("daemon.log"),
		});
	});

	describe("POST /api/v1/client-errors", () => {
		let rig: Awaited<ReturnType<typeof createHttpRig>>;
		const previousHome = process.env.PULSAR_HOME;

		beforeAll(async () => {
			rig = await createHttpRig({ prefix: "clienterr", tempDir: true });
			process.env.PULSAR_HOME = rig.dir!;
		});
		afterAll(async () => {
			await rig.close();
			restoreEnv("PULSAR_HOME", previousHome);
		});

		const send = (body: string, headers: Record<string, string>) =>
			fetch(`${rig.base}/api/v1/client-errors`, {
				method: "POST",
				body,
				headers,
			});

		test("logs valid reports, accepts same-origin beacons, and rejects invalid/oversized/rate-limited", async () => {
			const h = { "X-Pulsar": "1", "Content-Type": "application/json" };
			expect((await send(JSON.stringify(report()), h)).status).toBe(204);
			expect(rig.service.clientErrors.recent()).toHaveLength(1);
			await flushLog();
			expect(readFileSync(join(rig.dir!, "daemon.log"), "utf8")).toContain(
				"client load error: kind=chunk build=abc123def456 sw=0123456789ab/active url=/_app/UsageView.Bx3k.js",
			);
			const status = (await rig.service.handle(
				{
					principal: { kind: "terminal" },
					closed: new AbortController().signal,
					emit: () => {},
				},
				"status",
				{},
			)) as { clientErrors: { count: number } };
			expect(status.clientErrors.count).toBe(1);

			expect(
				(
					await send(JSON.stringify(report({ kind: "boot" })), {
						"Content-Type": "text/plain",
						"Sec-Fetch-Site": "same-origin",
					})
				).status,
			).toBe(204);
			expect(
				(
					await send(JSON.stringify(report()), {
						"Content-Type": "text/plain",
					})
				).status,
			).toBe(403);
			expect((await send('{"kind":"chunk"}', h)).status).toBe(400);
			expect(
				(await send(JSON.stringify({ ...report(), pad: "x".repeat(9000) }), h))
					.status,
			).toBe(413);
			let last = 0;
			for (let i = 0; i < PER_MINUTE; i++)
				last = (await send(JSON.stringify(report()), h)).status;
			expect(last).toBe(429);
		});
	});
});
