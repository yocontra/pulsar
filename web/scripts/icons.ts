import { readFileSync } from "node:fs";
import { launch } from "@e2e-dev/core";
import { surfaceOf, web } from "@e2e-dev/web/engine";

const pub = new URL("../public/", import.meta.url).pathname;
const svg = readFileSync(`${pub}icon.svg`, "utf8");
const out: [string, number, number][] = [
	["apple-touch-icon.png", 180, 1],
	["icon-192.png", 192, 1],
	["icon-512.png", 512, 1],
	["icon-maskable-512.png", 512, 0.8],
];

const engine = web();
const host = await launch(engine);
try {
	const session = await host.newSession();
	try {
		await session.browser.goto("about:blank");
		const page = surfaceOf(engine)?.page();
		if (!page) throw new Error("could not access page");
		for (const [name, size, scale] of out) {
			await page.setViewportSize({ width: size, height: size });
			const art = Math.round(size * scale);
			await page.setContent(
				`<body style="margin:0;background:#06070f;display:grid;place-items:center;width:${size}px;height:${size}px">${svg.replace("<svg ", `<svg width="${art}" height="${art}" `)}</body>`,
			);
			await page.screenshot({ path: `${pub}${name}`, omitBackground: false });
			console.log(name, size);
		}
	} finally {
		await session.close();
	}
} finally {
	await host.close();
}
