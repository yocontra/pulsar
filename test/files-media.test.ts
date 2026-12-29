import { describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Files, viewerMediaType } from "../src/service/files.ts";

describe("viewerMediaType", () => {
	test("sniffs video, audio, svg, avif, bmp, ico, and pdf", () => {
		expect(
			viewerMediaType(
				Buffer.from([
					0, 0, 0, 0x18, 0x66, 0x74, 0x79, 0x70, 0x69, 0x73, 0x6f, 0x6d,
				]),
				"clip.mp4",
			),
		).toBe("video/mp4");
		expect(
			viewerMediaType(
				Buffer.from([
					0, 0, 0, 0x18, 0x66, 0x74, 0x79, 0x70, 0x71, 0x74, 0x20, 0x20,
				]),
				"clip.mov",
			),
		).toBe("video/quicktime");
		expect(
			viewerMediaType(
				Buffer.from([0x1a, 0x45, 0xdf, 0xa3, 0x9f, 0x42]),
				"clip.webm",
			),
		).toBe("video/webm");
		expect(
			viewerMediaType(Buffer.from("OggS\x00\x02\x00\x00"), "clip.ogv"),
		).toBe("video/ogg");
		expect(
			viewerMediaType(Buffer.from("OggS\x00\x02\x00\x00"), "sound.ogg"),
		).toBe("audio/ogg");
		expect(
			viewerMediaType(Buffer.from("ID3\x04\x00\x00\x00"), "song.mp3"),
		).toBe("audio/mpeg");
		expect(
			viewerMediaType(Buffer.from("RIFF\x24\x00\x00\x00WAVEfmt "), "chime.wav"),
		).toBe("audio/wav");
		expect(
			viewerMediaType(Buffer.from("fLaC\x00\x00\x00\x22"), "track.flac"),
		).toBe("audio/flac");
		expect(
			viewerMediaType(
				Buffer.from([
					0, 0, 0, 0x18, 0x66, 0x74, 0x79, 0x70, 0x61, 0x76, 0x69, 0x66,
				]),
				"pic.avif",
			),
		).toBe("image/avif");
		expect(
			viewerMediaType(
				Buffer.from('<svg xmlns="http://www.w3.org/2000/svg"></svg>'),
				"logo.svg",
			),
		).toBe("image/svg+xml");
		expect(
			viewerMediaType(
				Buffer.from('<?xml version="1.0"?><svg></svg>'),
				"icon.svg",
			),
		).toBe("image/svg+xml");
		expect(
			viewerMediaType(Buffer.from("<html>not svg</html>"), "evil.svg"),
		).toBeNull();
		expect(viewerMediaType(Buffer.from("%PDF-1.7\n"), "doc.pdf")).toBe(
			"application/pdf",
		);
	});
});

describe("Files.read and Files.media", () => {
	test("classifies video/audio/svg, serves downloads, and refuses secrets", async () => {
		const dir = mkdtempSync(join(tmpdir(), "pulsar-media-"));
		try {
			const mp4 = Buffer.from([
				0, 0, 0, 0x18, 0x66, 0x74, 0x79, 0x70, 0x69, 0x73, 0x6f, 0x6d, 0, 0, 2,
				0,
			]);
			writeFileSync(join(dir, "demo.mp4"), mp4);
			writeFileSync(join(dir, "sound.wav"), "RIFF\x24\x00\x00\x00WAVEfmt ");
			writeFileSync(join(dir, "logo.svg"), "<svg><rect/></svg>");
			writeFileSync(
				join(dir, "app.bin"),
				Buffer.from([0x7f, 0x45, 0x4c, 0x46, 0]),
			);
			writeFileSync(join(dir, ".env"), "SECRET=1\n");

			const files = new Files(() => ({ cwd: dir }));
			const v = await files.read("a", "demo.mp4");
			expect(v.kind).toBe("video");
			expect(v.mediaType).toBe("video/mp4");

			const au = await files.read("a", "sound.wav");
			expect(au.kind).toBe("audio");
			expect(au.mediaType).toBe("audio/wav");

			const svg = await files.read("a", "logo.svg");
			expect(svg.kind).toBe("image");
			expect(svg.mediaType).toBe("image/svg+xml");

			const m = await files.media("a", "demo.mp4");
			expect(m.kind).toBe("local");
			if (m.kind === "local") expect(m.mediaType).toBe("video/mp4");

			await expect(files.media("a", "app.bin")).rejects.toThrow();
			const dl = await files.media("a", "app.bin", undefined, {
				download: true,
			});
			expect(dl.kind).toBe("local");
			if (dl.kind === "local")
				expect(dl.mediaType).toBe("application/octet-stream");

			await expect(
				files.media("a", ".env", undefined, { download: true }),
			).rejects.toThrow();
		} finally {
			rmSync(dir, { recursive: true, force: true });
		}
	});
});
