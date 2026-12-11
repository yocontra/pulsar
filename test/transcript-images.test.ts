import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import {
	appendFileSync,
	mkdirSync,
	mkdtempSync,
	rmSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { driverFor } from "../src/harnesses/index.ts";
import type { HarnessDriver } from "../src/harnesses/types.ts";
import { dedupe, TranscriptTailer } from "../src/transcripts/tailer.ts";
import {
	newParseState,
	type TranscriptEvent,
} from "../src/transcripts/types.ts";
import {
	claudeAssistant,
	claudeToolUse,
	codexResponse,
	jsonl,
	piToolResult,
	claudeUser as tbClaudeUser,
} from "./transcript-builders.ts";

const PNG =
		"iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==",
	PNG_BYTES = Buffer.from(PNG, "base64"),
	WEBP_BYTES = Buffer.concat([
		Buffer.from("RIFF"),
		Buffer.from([4, 0, 0, 0]),
		Buffer.from("WEBPVP8 "),
	]),
	SVG = Buffer.from(
		'<svg xmlns="http://www.w3.org/2000/svg"><script>alert(1)</script></svg>',
	).toString("base64"),
	TS = "2026-11-10T12:00:00.000Z",
	parse = (h: string) => (driverFor(h) as HarnessDriver).transcript!.parse,
	parseLines = (h: string, records: object[]) => {
		const state = newParseState({ atStart: false, cwd: "/work/demo" });
		return { events: dedupe(parse(h)(jsonl(...records), state)), state };
	},
	cImg = (data: string, mediaType = "image/png") => ({
		type: "image",
		source: { type: "base64", media_type: mediaType, data },
	}),
	cUser = (uuid: string, content: unknown[]) =>
		tbClaudeUser(content, { uuid, timestamp: TS }),
	piRes = (id: string, callId: string, content: unknown[]) =>
		piToolResult(callId, "shot", content, { id, timestamp: TS });

test("claude, codex & pi strip base64, handle blob refs & drop SVG/URLs", () => {
	const cl = parseLines("claude", [
			cUser("u1", [cImg(PNG), { type: "text", text: "[Image #1] what?" }]),
			claudeAssistant([claudeToolUse("Screenshot", {}, "t1")], {
				uuid: "a1",
				timestamp: TS,
				message: { id: "m-a1", model: "claude-test" },
			}),
			cUser("u3", [
				{
					type: "tool_result",
					tool_use_id: "t1",
					content: [{ type: "text", text: "shot" }, cImg(PNG)],
				},
			]),
			cUser("u4", [
				cImg(SVG, "image/svg+xml"),
				{ type: "image", source: { type: "url", url: "https://x.test/a.png" } },
				{ type: "text", text: "look" },
			]),
		]),
		cx = parseLines("codex", [
			codexResponse(
				{
					type: "custom_tool_call_output",
					id: "ctco_1",
					call_id: "c1",
					output: [
						{ type: "input_text", text: "ok" },
						{ type: "input_image", image_url: `data:image/png;base64,${PNG}` },
					],
				},
				{ timestamp: TS },
			),
		]),
		pi = parseLines("pi", [
			piRes("r1", "c1", [
				{ type: "image", data: PNG, mimeType: "image/png" },
				{
					type: "image",
					data: `blob:sha256:${"a".repeat(64)}`,
					mimeType: "image/webp",
				},
			]),
		]);
	expect([
		cl.events.find((e) => e.id === "u1#1")?.images,
		cl.events.find((e) => e.kind === "tool_result")?.images?.map((i) => i.id),
		cl.events.find((e) => e.id === "u4#2")?.images,
		cl.state.images.get("u3#0#img0")?.encoding,
		JSON.stringify(cl.events).includes(PNG.slice(0, 20)),
		cx.events.find((e) => e.id === "ctco_1")?.images,
		pi.events.find((e) => e.id === "r1")?.images,
		pi.state.images.get("r1#img1")?.encoding,
	]).toEqual([
		[
			{
				id: "u1#1#img0",
				mediaType: "image/png",
				url: "",
				bytes: PNG_BYTES.length,
			},
		],
		["u3#0#img0"],
		undefined,
		"base64",
		false,
		[
			{
				id: "ctco_1#img0",
				mediaType: "image/png",
				url: "",
				bytes: PNG_BYTES.length,
			},
		],
		[
			{
				id: "r1#img0",
				mediaType: "image/png",
				url: "",
				bytes: PNG_BYTES.length,
			},
			{ id: "r1#img1", mediaType: "image/webp", url: "" },
		],
		"blob",
	]);
});

describe("tailer: images & PDFs", () => {
	let dir: string, tailer: TranscriptTailer;
	const paths = new Map<string, { path: string; harness: string }>(),
		write = (file: string, records: object[]) =>
			writeFileSync(
				file,
				records.map((r) => `${JSON.stringify(r)}\n`).join(""),
			);

	beforeEach(() => {
		dir = mkdtempSync(join(tmpdir(), "pulsar-images-"));
		paths.clear();
		tailer = new TranscriptTailer({
			pollMs: 20,
			resolve: (id) => {
				const p = paths.get(id);
				return p
					? { source: { kind: "file", path: p.path }, parse: parse(p.harness) }
					: null;
			},
		});
	});
	afterEach(() => {
		tailer.close();
		rmSync(dir, { recursive: true, force: true });
	});

	test("URLs, isolation, live cleanup, omp blobs, PDF docs & >10 MB limit", async () => {
		const file = join(dir, "claude.jsonl");
		write(file, [cUser("u1", [cImg(PNG), { type: "text", text: "hi" }])]);
		paths.set("claude:one", { path: file, harness: "claude" });
		paths.set("claude:two", { path: file, harness: "claude" });
		const img = (await tailer.read("claude:one"))!.events[0]!.images![0]!;
		expect([
			img.url,
			await tailer.image("claude:one", img.id),
			await tailer.image("claude:two", img.id),
		]).toEqual([
			"/api/v1/agents/claude%3Aone/transcript/images/u1%231%23img0",
			{ ok: true, mediaType: "image/png", data: PNG_BYTES },
			{ ok: false, reason: "not_found" },
		]);

		const live = join(dir, "pi.jsonl");
		write(live, [
			{
				type: "message",
				id: "u0",
				timestamp: TS,
				message: { role: "user", content: "start" },
			},
		]);
		paths.set("pi:live", { path: live, harness: "pi" });
		const got: TranscriptEvent[] = [],
			offLive = tailer.subscribe("pi:live", (ev) => got.push(...ev));
		await tailer.ready("pi:live");
		appendFileSync(
			live,
			`${JSON.stringify(piRes("r1", "c1", [{ type: "image", data: PNG, mimeType: "image/png" }]))}\n`,
		);
		await tailer.poke();
		for (let i = 0; i < 200 && !got.some((e) => e.images); i++)
			await Bun.sleep(10);
		expect(got.find((e) => e.images)?.images?.[0]?.url).toContain(
			"/transcript/images/r1%23img0",
		);
		expect((await tailer.image("pi:live", "r1#img0")).ok).toBe(true);
		offLive();
		rmSync(live);
		write(live, [
			{
				type: "message",
				id: "x",
				timestamp: TS,
				message: { role: "user", content: "new" },
			},
		]);
		expect((await tailer.image("pi:live", "r1#img0")).ok).toBe(false);

		const agentDir = join(dir, "agent"),
			sessions = join(agentDir, "sessions", "--work--", "parent"),
			hash = "b".repeat(64);
		mkdirSync(sessions, { recursive: true });
		mkdirSync(join(agentDir, "blobs"));
		writeFileSync(join(agentDir, "blobs", hash), WEBP_BYTES);
		const ompFile = join(sessions, "sub.jsonl");
		write(ompFile, [
			piRes("r1", "c1", [
				{ type: "image", data: `blob:sha256:${hash}`, mimeType: "image/webp" },
				{
					type: "image",
					data: `blob:sha256:${"c".repeat(64)}`,
					mimeType: "image/png",
				},
				{ type: "image", data: SVG, mimeType: "image/png" },
			]),
		]);
		paths.set("omp:s", { path: ompFile, harness: "pi" });
		await tailer.read("omp:s");
		expect([
			await tailer.image("omp:s", "r1#img0"),
			await tailer.image("omp:s", "r1#img1"),
			await tailer.image("omp:s", "r1#img2"),
		]).toEqual([
			{ ok: true, mediaType: "image/webp", data: WEBP_BYTES },
			{ ok: false, reason: "not_found" },
			{ ok: false, reason: "unsupported" },
		]);

		const pdf = Buffer.from(
				"%PDF-1.4\n1 0 obj << /Type /Catalog /Pages 2 0 R >> endobj\n2 0 obj << /Type /Pages /Count 2 >> endobj\n3 0 obj << /Type /Page >> endobj\n4 0 obj << /Type /Page >> endobj\n%%EOF\n",
			),
			pdfFile = join(dir, "pdf.jsonl");
		write(pdfFile, [
			claudeAssistant(
				[claudeToolUse("Read", { file_path: "/w/spec.pdf" }, "t1")],
				{ uuid: "a1", timestamp: TS, message: { id: "m1" } },
			),
			cUser("u1", [
				{
					type: "tool_result",
					tool_use_id: "t1",
					content: [
						{
							type: "document",
							source: {
								type: "base64",
								media_type: "application/pdf",
								data: pdf.toString("base64"),
							},
						},
					],
				},
			]),
		]);
		paths.set("claude:pdf", { path: pdfFile, harness: "claude" });
		const pdfPage = (await tailer.read("claude:pdf"))!;
		expect(
			pdfPage.events.find((e) => e.kind === "tool_result")?.documents?.[0],
		).toMatchObject({
			id: "u1#0#doc0",
			mediaType: "application/pdf",
			name: "spec.pdf",
			pages: 2,
		});
		expect(await tailer.image("claude:pdf", "u1#0#doc0")).toEqual({
			ok: true,
			mediaType: "application/pdf",
			data: pdf,
		});

		const bigFile = join(dir, "big.jsonl");
		write(bigFile, [
			piRes("r1", "c1", [
				{
					type: "image",
					data: "A".repeat(Math.ceil(((10 * 1024 * 1024 + 10) * 4) / 3)),
					mimeType: "image/png",
				},
			]),
		]);
		paths.set("pi:big", { path: bigFile, harness: "pi" });
		await tailer.read("pi:big");
		expect(await tailer.image("pi:big", "r1#img0")).toEqual({
			ok: false,
			reason: "too_large",
		});
	});
});
