import { expect, test } from "bun:test";
import {
	mkdtempSync,
	readdirSync,
	rmSync,
	symlinkSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { acpContentText } from "../src/harnesses/acp-content.ts";
import { AcpMediaWriter } from "../src/harnesses/acp-media.ts";
import { acpTranscript } from "../src/harnesses/acp-transcript.ts";
import {
	acpImageDirectory,
	readAcpMedia,
} from "../src/transcripts/acp-images.ts";
import { newParseState } from "../src/transcripts/types.ts";
import { JPEG_BASE64, PNG_BASE64 } from "./fixtures/acp-image-samples.ts";
import { SAMPLE_PDF } from "./fixtures/sample-pdf.ts";

function withTmp(prefix: string, fn: (dir: string) => Promise<void> | void) {
	const dir = mkdtempSync(join(tmpdir(), prefix));
	return Promise.resolve(fn(dir)).finally(() =>
		rmSync(dir, { recursive: true, force: true }),
	);
}
const pdfBytes = Buffer.from(SAMPLE_PDF);
const pdfBlob = pdfBytes.toString("base64");
const pngBytes = Buffer.from(PNG_BASE64, "base64");

test("ACP image storage checks type, scope, byte limits & integrity after reopen", () =>
	withTmp("pulsar-acp-image-", async (dir) => {
		const transcript = join(dir, "root.jsonl");
		const png = {
			type: "image",
			mimeType: "image/png",
			data: PNG_BASE64,
		} as const;
		const writer = new AcpMediaWriter(transcript, undefined, pngBytes.length);
		expect([
			writer.save({ ...png, data: "file:///private/image.png" }),
			writer.save({ ...png, mimeType: "image/jpeg" }),
			writer.save({ type: "resource_link", uri: "file:///p.png", name: "p" }),
		]).toEqual([null, null, null]);
		const ref = writer.save(png)!;
		expect(ref).toMatchObject({
			mediaType: "image/png",
			bytes: pngBytes.length,
		});
		const reopened = new AcpMediaWriter(transcript, undefined, pngBytes.length);
		expect([
			reopened.save(png),
			reopened.save({
				type: "image",
				mimeType: "image/jpeg",
				data: JPEG_BASE64,
			}),
		]).toEqual([ref, null]);
		const files = acpImageDirectory(transcript);
		expect([
			readdirSync(files),
			await readAcpMedia(transcript, ref),
			await readAcpMedia(join(dir, "other.jsonl"), ref),
			await readAcpMedia(transcript, { ...ref, scope: "../elsewhere" }),
			await readAcpMedia(transcript, { ...ref, digest: "../../other" }),
			await readAcpMedia(transcript, { ...ref, bytes: pngBytes.length + 1 }),
		]).toEqual([[ref.digest], pngBytes, null, null, null, null]);
		const path = join(files, ref.digest);
		const other = join(dir, "other-file");
		writeFileSync(other, pngBytes);
		rmSync(path);
		symlinkSync(other, path);
		expect(await readAcpMedia(transcript, ref)).toBeNull();
		rmSync(path);
		writeFileSync(path, Buffer.alloc(pngBytes.length));
		expect(await readAcpMedia(transcript, ref)).toBeNull();
	}));

test("embedded PDFs & inline media validate MIME, bytes, ownership & names", () =>
	withTmp("pulsar-acp-media-", async (dir) => {
		const transcript = join(dir, "root.jsonl");
		const uri = "file:///private/drafts/Review%20notes.pdf?token=secret#local";
		const block = (u: string, blob = pdfBlob) => ({
			type: "resource" as const,
			resource: { mimeType: "application/pdf", uri: u, blob },
		});
		const writer = new AcpMediaWriter(transcript, undefined, pdfBytes.length);
		const ref = writer.save(block(uri))!;
		expect(ref).toMatchObject({
			mediaType: "application/pdf",
			name: "Review notes.pdf",
			bytes: pdfBytes.length,
		});
		expect([
			await readAcpMedia(transcript, ref),
			await readAcpMedia(join(dir, "child.jsonl"), ref),
			await readAcpMedia(transcript, { ...ref, name: "../review.pdf" }),
		]).toEqual([pdfBytes, null, null]);
		expect([
			writer.save(block(uri, PNG_BASE64)),
			writer.save(block("https://example.invalid/..%2Fprivate.pdf"))?.name,
		]).toEqual([null, undefined]);

		const state = newParseState();
		const [ev] = acpTranscript.parse(
			JSON.stringify({ id: "report", text: "Review", acpImages: [ref] }),
			state,
		);
		expect(ev?.documents?.[0]).toMatchObject({
			id: `report#doc0-${ref.digest}`,
			name: ref.name,
			bytes: ref.bytes,
		});
		expect(state.images.get(ev!.documents![0]!.id)?.at).toEqual([
			"acpImages",
			0,
		]);
		for (const priv of [uri, "secret", pdfBlob, "acpImages"])
			expect(JSON.stringify(ev)).not.toContain(priv);

		const pdfLink = {
			type: "resource_link",
			uri: `data:application/pdf;base64,${pdfBlob}`,
			name: "Field guide.pdf",
		} as const;
		const inlineWriter = new AcpMediaWriter(
			join(dir, "inline.jsonl"),
			"replay",
			pdfBytes.length,
		);
		const inlineRef = inlineWriter.save(pdfLink)!;
		expect([
			inlineWriter.save({
				...pdfLink,
				uri: `DATA:APPLICATION/PDF;BASE64,${pdfBlob}`,
			}),
			acpContentText(pdfLink),
			acpContentText({ ...pdfLink, mimeType: "image/png", name: pdfLink.uri }),
			inlineWriter.save({ ...pdfLink, name: "../elsewhere.pdf" })?.name,
			inlineWriter.save({ ...pdfLink, mimeType: "image/png" }),
			inlineWriter.save({ ...pdfLink, uri: "https://example.invalid/r.pdf" }),
		]).toEqual([inlineRef, "[document]", "[resource]", undefined, null, null]);

		const imgWriter = new AcpMediaWriter(
			join(dir, "raster.jsonl"),
			"replay",
			pngBytes.length,
		);
		const link = {
			type: "resource_link",
			uri: `data:image/png;base64,${PNG_BASE64}`,
			name: "fixture.png",
		} as const;
		const imgRef = imgWriter.save(link)!;
		expect([
			acpContentText(link),
			await readAcpMedia(join(dir, "raster.jsonl"), imgRef),
			imgWriter.save({
				...link,
				uri: `data:image/svg+xml;base64,${PNG_BASE64}`,
			}),
			imgWriter.save({ ...link, mimeType: "image/jpeg" }),
		]).toEqual(["[image]", pngBytes, null, null]);
	}));
