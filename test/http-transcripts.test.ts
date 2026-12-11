import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { appendFileSync, copyFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { driverFor } from "../src/harnesses/index.ts";
import type { HarnessDriver } from "../src/harnesses/types.ts";
import type { PulsarService } from "../src/service/index.ts";
import type { TranscriptEvent } from "../src/transcripts/types.ts";
import { until } from "./helpers.ts";
import { createHttpRig, type SseEvent } from "./http-harness.ts";
import { jsonl, piEntry, piToolResult } from "./transcript-builders.ts";

const PI = join(
	import.meta.dir,
	"fixtures/transcripts/pi/2026-11-10T12-00-00-000Z_0000dddd-1111-4222-8333-444455556666.jsonl",
);
const line = (id: string, text: string) => jsonl(piEntry("user", text, { id }));
const PNG =
	"iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==";
const SVG = Buffer.from(
	'<svg xmlns="http://www.w3.org/2000/svg"><script>alert(1)</script></svg>',
).toString("base64");

let rig: Awaited<ReturnType<typeof createHttpRig>>;
let [dir, service, base]: [string, PulsarService, string] = [
	"",
	undefined!,
	"",
];
const files = new Map<string, string>();
const enc = encodeURIComponent;

function addAgent(sessionId: string, withLog: boolean) {
	if (withLog) {
		const file = join(dir, `${sessionId}.jsonl`);
		copyFileSync(PI, file);
		files.set(sessionId, file);
	}
	return rig.seedAgent({ sessionId });
}
const api = (path: string, init?: RequestInit) => rig.api(path, init);
const transcripts = (events: SseEvent[], agent: string) =>
	events.filter((e) => e.event === "transcript" && e.data.agent === agent);

beforeAll(async () => {
	const parse = (driverFor("pi") as HarnessDriver).transcript!.parse;
	rig = await createHttpRig({
		prefix: "http-transcripts",
		tempDir: true,
		service: {
			transcripts: {
				pollMs: 20,
				resolve: (a) =>
					a.sessionId && files.get(a.sessionId)
						? { source: { kind: "file", path: files.get(a.sessionId)! }, parse }
						: null,
			},
		},
		http: { hub: { coalesceMs: 60_000 } },
	});
	({ dir, service, base } = rig as typeof rig & { dir: string });
});
afterAll(() => rig.close());

describe("transcript pages, SSE & images", () => {
	test("paging, errors, SSE appends, ?stream= & gap", async () => {
		const agent = addAgent("page-1", true);
		const res = await api(`/agents/${enc(agent.id)}/transcript`);
		expect([res.status, res.headers.get("cache-control")]).toEqual([
			200,
			"no-store",
		]);
		const page = (await res.json()) as {
			events: TranscriptEvent[];
			available: boolean;
		};
		expect([
			page.available,
			page.events.some((e) => e.id === "cm000001"),
		]).toEqual([true, true]);

		const bare = addAgent("page-bare", false);
		expect([
			await (await api(`/agents/${enc(bare.id)}/transcript`)).json(),
			(await api("/agents/pi%3Anobody/transcript")).status,
			(await api(`/agents/${enc(agent.id)}/transcript?cursor=bad`)).status,
			(await fetch(`${base}/api/v1/agents/${enc(agent.id)}/transcript`)).status,
		]).toEqual([
			{ events: [], cursor: null, available: false, missing: "not_found" },
			404,
			400,
			403,
		]);

		const st = addAgent("stream-1", true);
		const ss = await rig.openSse();
		expect(
			(await api(`/agents/${enc(st.id)}/transcript?stream=${ss.streamId}`))
				.status,
		).toBe(200);
		expect(service.transcripts.tailer.subscribers(st.id)).toBe(1);
		appendFileSync(files.get("stream-1")!, line("after-page", "right after"));
		await until(() => transcripts(ss.events, st.id).length > 0, 2000);
		expect(
			transcripts(ss.events, st.id).flatMap((e) =>
				(e.data.events as TranscriptEvent[]).map((x) => x.id),
			),
		).toEqual(["after-page"]);
		const lastId = transcripts(ss.events, st.id).at(-1)!.id;
		ss.close();
		await until(() => service.transcripts.tailer.subscribers(st.id) === 0);

		const desk = await rig.openSse();
		await desk.subscribe({ session: st.id });
		await service.transcripts.ready(st.id);
		appendFileSync(files.get("stream-1")!, line("seen-1", "after"));
		await until(() => transcripts(desk.events, st.id).length > 0, 2000);
		const back = await rig.openSse({ lastEventId: lastId });
		await until(
			() =>
				back.events.some(
					(e) => e.event === "gap" && e.data.topic === "transcript",
				),
			2000,
		);
		back.close();
		desk.close();
	});

	test("safe PNG serving, SVG refusal & ACL/404s", async () => {
		const imageAgent = (sessionId: string) => {
			const agent = addAgent(sessionId, false);
			const file = join(dir, `${sessionId}.jsonl`);
			writeFileSync(
				file,
				jsonl(
					piToolResult(
						"c1",
						"screenshot",
						[
							{ type: "text", text: "done" },
							{ type: "image", data: PNG, mimeType: "image/png" },
							{ type: "image", data: SVG, mimeType: "image/svg+xml" },
							{ type: "image", data: SVG, mimeType: "image/png" },
						],
						{ id: "r1" },
					),
				),
			);
			files.set(sessionId, file);
			return agent;
		};
		const [agent, other] = [imageAgent("img-1"), imageAgent("img-4")];
		const images = (
			(await (await api(`/agents/${enc(agent.id)}/transcript`)).json()) as {
				events: TranscriptEvent[];
			}
		).events.flatMap((e) => e.images ?? []);
		expect(images.map((i) => [i.id, i.mediaType])).toEqual([
			["r1#img0", "image/png"],
			["r1#img1", "image/png"],
		]);
		const res = await api(images[0]!.url);
		expect([
			res.status,
			res.headers.get("content-type"),
			res.headers.get("x-content-type-options"),
			res.headers.get("content-security-policy"),
			Buffer.from(await res.arrayBuffer()),
			(await api(images[1]!.url)).status,
			(
				await api(
					`/agents/${enc(other.id)}/transcript/images/${enc(images[0]!.id)}`,
				)
			).status,
			(await fetch(`${base}${images[0]!.url}`)).status,
		]).toEqual([
			200,
			"image/png",
			"nosniff",
			"sandbox; default-src 'none'",
			Buffer.from(PNG, "base64"),
			415,
			404,
			403,
		]);
	});
});
