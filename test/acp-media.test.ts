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
const pdfBytes = Buffer.from(SAMPLE_PDF),
	pdfBlob = pdfBytes.toString("base64"),
	pngBytes = Buffer.from(PNG_BASE64, "base64");

test("ACP image storage checks type, scope, byte limits & integrity after reopen", () =>
	withTmp("pulsar-acp-image-", async (dir) => {
		const transcript = join(dir, "root.jsonl"),
			png = { type: "image", mimeType: "image/png", data: PNG_BASE64 } as const,
			jpg = {
				type: "image",
				mimeType: "image/jpeg",
				data: JPEG_BASE64,
			} as const,
			writer = new AcpMediaWriter(transcript, undefined, pngBytes.length);
		for (const bad of [
			{ ...png, data: "file:///private/image.png" },
			{ ...png, mimeType: "image/jpeg" },
			{ ...png, data: `${PNG_BASE64}bad-padding` },
			{ type: "resource_link", uri: "file:///private/image.png", name: "p" },
		] as const)
			expect(writer.save(bad)).toBeNull();
		const ref = writer.save(png)!;
		expect(ref).toMatchObject({
			mediaType: "image/png",
			bytes: pngBytes.length,
		});
		const reopened = new AcpMediaWriter(transcript, undefined, pngBytes.length);
		expect([reopened.save(png), reopened.save(jpg)]).toEqual([ref, null]);
		const files = acpImageDirectory(transcript);
		expect([
			readdirSync(files),
			await readAcpMedia(transcript, ref),
			await readAcpMedia(join(dir, "other.jsonl"), ref),
			await readAcpMedia(transcript, { ...ref, scope: "../elsewhere" }),
			await readAcpMedia(transcript, { ...ref, digest: "../../other" }),
			await readAcpMedia(transcript, { ...ref, bytes: pngBytes.length + 1 }),
		]).toEqual([[ref.digest], pngBytes, null, null, null, null]);
		const path = join(files, ref.digest),
			other = join(dir, "other-file");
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
		const transcript = join(dir, "root.jsonl"),
			uri = "file:///private/drafts/Review%20notes.pdf?token=secret#local",
			block = (u: string, blob = pdfBlob) => ({
				type: "resource" as const,
				resource: { mimeType: "application/pdf", uri: u, blob },
			});
		const writer = new AcpMediaWriter(transcript, undefined, pdfBytes.length),
			ref = writer.save(block(uri))!;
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
		for (const bad of [
			{ type: "image", data: PNG_BASE64, mimeType: "image/png" },
			block(uri, PNG_BASE64),
			block(uri, pdfBytes.subarray(0, -12).toString("base64")),
			{
				type: "resource_link",
				uri,
				name: "Review notes.pdf",
				mimeType: "application/pdf",
			},
		] as const)
			expect(writer.save(bad)).toBeNull();
		for (const n of ["..%2Fprivate.pdf", "abc%E2%80%AEdef.pdf", "random.png"]) {
			const saved = writer.save(block(`https://example.invalid/${n}`));
			expect([saved?.digest, saved?.name]).toEqual([ref.digest, undefined]);
		}

		const state = newParseState(),
			[ev] = acpTranscript.parse(
				JSON.stringify({ id: "report", text: "Review", acpImages: [ref] }),
				state,
			);
		expect(ev?.documents?.[0]).toMatchObject({
			id: `report#doc0-${ref.digest}`,
			name: ref.name,
			bytes: ref.bytes,
		});
		expect([ev?.images, state.images.get(ev!.documents![0]!.id)?.at]).toEqual([
			undefined,
			["acpImages", 0],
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
			),
			inlineRef = inlineWriter.save(pdfLink)!;
		expect([
			inlineRef,
			inlineWriter.save({
				...pdfLink,
				uri: `DATA:APPLICATION/PDF;BASE64,${pdfBlob}`,
			}),
		]).toEqual([
			expect.objectContaining({
				mediaType: "application/pdf",
				name: "Field guide.pdf",
			}),
			inlineRef,
		]);
		expect([
			acpContentText(pdfLink),
			acpContentText({ type: "text", text: pdfLink.uri }),
			acpContentText({ ...pdfLink, mimeType: "image/png", name: pdfLink.uri }),
			inlineWriter.save({ ...pdfLink, name: "../elsewhere.pdf" })?.name,
		]).toEqual(["[document]", pdfLink.uri, "[resource]", undefined]);
		for (const bad of [
			{ ...pdfLink, mimeType: "image/png" },
			{ ...pdfLink, uri: `data:application/pdf;base64,${PNG_BASE64}` },
			{ ...pdfLink, uri: "https://example.invalid/report.pdf" },
		])
			expect(inlineWriter.save(bad)).toBeNull();
		expect(
			new AcpMediaWriter(
				join(dir, "lim.jsonl"),
				undefined,
				pdfBytes.length - 1,
			).save(pdfLink),
		).toBeNull();

		const imgWriter = new AcpMediaWriter(
				join(dir, "raster.jsonl"),
				"replay",
				pngBytes.length,
			),
			resource = {
				type: "resource",
				resource: {
					uri: "file:///fixture.png",
					mimeType: "image/png",
					blob: PNG_BASE64,
				},
			} as const,
			link = {
				type: "resource_link",
				uri: `data:image/png;base64,${PNG_BASE64}`,
				name: "fixture.png",
			} as const;
		const imgRef = imgWriter.save(resource)!;
		expect([
			imgRef,
			imgWriter.save(link),
			acpContentText(resource),
			acpContentText(link),
			await readAcpMedia(join(dir, "raster.jsonl"), imgRef),
			await readAcpMedia(join(dir, "other.jsonl"), imgRef),
		]).toEqual([
			expect.objectContaining({
				bytes: pngBytes.length,
				mediaType: "image/png",
			}),
			imgRef,
			"[image]",
			"[image]",
			pngBytes,
			null,
		]);
		for (const bad of [
			{ ...link, mimeType: "image/jpeg" },
			{ ...link, uri: `data:image/jpeg;base64,${PNG_BASE64}` },
			{ ...link, uri: `data:image/svg+xml;base64,${PNG_BASE64}` },
			{ ...link, uri: "file:///fixture.png" },
			{
				...resource,
				resource: { ...resource.resource, mimeType: "image/jpeg" },
			},
		])
			expect(imgWriter.save(bad)).toBeNull();
	}));
