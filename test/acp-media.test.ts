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

test("ACP image storage checks type, scope, byte limits and integrity after reopen", () =>
	withTmp("pulsar-acp-image-", async (dir) => {
		const transcript = join(dir, "root.jsonl");
		const png = {
			type: "image",
			mimeType: "image/png",
			data: PNG_BASE64,
		} as const;
		const jpg = {
			type: "image",
			mimeType: "image/jpeg",
			data: JPEG_BASE64,
		} as const;
		const bytes = Buffer.from(PNG_BASE64, "base64");
		const writer = new AcpMediaWriter(transcript, undefined, bytes.length);
		for (const bad of [
			{ ...png, data: "file:///private/image.png" },
			{ ...png, mimeType: "image/jpeg" },
			{ ...png, data: `${PNG_BASE64}bad-padding` },
			{
				type: "resource_link",
				uri: "file:///private/image.png",
				name: "preview",
			},
		] as const)
			expect(writer.save(bad)).toBeNull();
		const ref = writer.save(png)!;
		expect(ref).toMatchObject({ mediaType: "image/png", bytes: bytes.length });
		const reopened = new AcpMediaWriter(transcript, undefined, bytes.length);
		expect(reopened.save(png)).toEqual(ref);
		expect(reopened.save(jpg)).toBeNull();
		const files = acpImageDirectory(transcript);
		expect(readdirSync(files)).toEqual([ref.digest]);
		expect(await readAcpMedia(transcript, ref)).toEqual(bytes);
		for (const bad of [
			{ ...ref, scope: "../elsewhere" },
			{ ...ref, digest: "../../other" },
			{ ...ref, bytes: bytes.length + 1 },
		])
			expect(await readAcpMedia(transcript, bad)).toBeNull();
		expect(await readAcpMedia(join(dir, "other.jsonl"), ref)).toBeNull();
		const path = join(files, ref.digest);
		const other = join(dir, "other-file");
		writeFileSync(other, bytes);
		rmSync(path);
		symlinkSync(other, path);
		expect(await readAcpMedia(transcript, ref)).toBeNull();
		rmSync(path);
		writeFileSync(path, Buffer.alloc(bytes.length));
		expect(await readAcpMedia(transcript, ref)).toBeNull();
	}));

test("embedded PDFs are digest-bound, share budget, expose safe names, and bind in transcripts", () =>
	withTmp("pulsar-acp-pdf-", async (dir) => {
		const transcript = join(dir, "root.jsonl");
		const bytes = Buffer.from(SAMPLE_PDF);
		const uri = "file:///private/drafts/Review%20notes.pdf?token=secret#local";
		const block = (u: string, blob = bytes.toString("base64")) => ({
			type: "resource" as const,
			resource: { mimeType: "application/pdf", uri: u, blob },
		});
		const writer = new AcpMediaWriter(transcript, undefined, bytes.length);
		const ref = writer.save(block(uri))!;
		expect(ref).toMatchObject({
			mediaType: "application/pdf",
			name: "Review notes.pdf",
			bytes: bytes.length,
		});
		expect(await readAcpMedia(transcript, ref)).toEqual(bytes);
		expect(await readAcpMedia(join(dir, "child.jsonl"), ref)).toBeNull();
		expect(
			await readAcpMedia(transcript, { ...ref, name: "../review.pdf" }),
		).toBeNull();
		for (const bad of [
			{ type: "image", data: PNG_BASE64, mimeType: "image/png" },
			block(uri, PNG_BASE64),
			block(uri, bytes.subarray(0, -12).toString("base64")),
			{
				type: "resource_link",
				uri,
				name: "Review notes.pdf",
				mimeType: "application/pdf",
			},
		] as const)
			expect(writer.save(bad)).toBeNull();
		for (const n of [
			"..%2Fprivate.pdf",
			"abc%0Adef.pdf",
			"abc%E2%80%AEdef.pdf",
			"random.png",
		]) {
			const safe = writer.save(block(`https://example.invalid/${n}`));
			expect(safe?.digest).toBe(ref.digest);
			expect(safe?.name).toBeUndefined();
		}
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
		expect(ev?.images).toBeUndefined();
		expect(state.images.get(ev!.documents![0]!.id)?.at).toEqual([
			"acpImages",
			0,
		]);
		for (const priv of [uri, "secret", bytes.toString("base64"), "acpImages"])
			expect(JSON.stringify(ev)).not.toContain(priv);
	}));

test("typed inline PDF and raster links/resources validate MIME, bytes and ownership", () =>
	withTmp("pulsar-acp-inline-", async (dir) => {
		const transcript = join(dir, "root.jsonl");
		const pdfBytes = Buffer.from(SAMPLE_PDF);
		const pdfBlob = pdfBytes.toString("base64");
		const pdfLink = {
			type: "resource_link",
			uri: `data:application/pdf;base64,${pdfBlob}`,
			name: "Field guide.pdf",
		} as const;
		const pdfWriter = new AcpMediaWriter(transcript, "replay", pdfBytes.length);
		const pdfRef = pdfWriter.save(pdfLink)!;
		expect(pdfRef).toMatchObject({
			mediaType: "application/pdf",
			name: pdfLink.name,
			bytes: pdfBytes.length,
		});
		expect(await readAcpMedia(transcript, pdfRef)).toEqual(pdfBytes);
		expect(await readAcpMedia(join(dir, "other.jsonl"), pdfRef)).toBeNull();
		expect(acpContentText(pdfLink)).toBe("[document]");
		expect(acpContentText({ type: "text", text: pdfLink.uri })).toBe(
			pdfLink.uri,
		);
		expect(
			pdfWriter.save({
				...pdfLink,
				uri: `DATA:APPLICATION/PDF;BASE64,${pdfBlob}`,
			}),
		).toEqual(pdfRef);
		expect(
			pdfWriter.save({ ...pdfLink, name: "../elsewhere.pdf" })?.name,
		).toBeUndefined();
		expect(
			acpContentText({ ...pdfLink, mimeType: "image/png", name: pdfLink.uri }),
		).toBe("[resource]");
		for (const bad of [
			{ ...pdfLink, mimeType: "image/png" },
			{ ...pdfLink, uri: `data:application/pdf;base64,${PNG_BASE64}` },
			{ ...pdfLink, uri: "https://example.invalid/report.pdf" },
		])
			expect(pdfWriter.save(bad)).toBeNull();
		expect(
			new AcpMediaWriter(
				join(dir, "limited.jsonl"),
				undefined,
				pdfBytes.length - 1,
			).save(pdfLink),
		).toBeNull();

		const pngBytes = Buffer.from(PNG_BASE64, "base64");
		const imgWriter = new AcpMediaWriter(
			join(dir, "raster.jsonl"),
			"replay",
			pngBytes.length,
		);
		const resource = {
			type: "resource",
			resource: {
				uri: "file:///fixture.png",
				mimeType: "image/png",
				blob: PNG_BASE64,
			},
		} as const;
		const link = {
			type: "resource_link",
			uri: `data:image/png;base64,${PNG_BASE64}`,
			name: "fixture.png",
		} as const;
		const imgRef = imgWriter.save(resource)!;
		expect(imgRef).toMatchObject({
			bytes: pngBytes.length,
			mediaType: "image/png",
		});
		expect([acpContentText(resource), acpContentText(link)]).toEqual([
			"[image]",
			"[image]",
		]);
		expect(imgWriter.save(link)).toEqual(imgRef);
		expect(await readAcpMedia(join(dir, "raster.jsonl"), imgRef)).toEqual(
			pngBytes,
		);
		expect(await readAcpMedia(join(dir, "other.jsonl"), imgRef)).toBeNull();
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
