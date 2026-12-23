import { type JsoncParser, useJsonc } from "../setup-kit/files.ts";

export async function loadJsonc(): Promise<void> {
	let m: JsoncParser & { default?: JsoncParser };
	try {
		m = await import("jsonc-parser/lib/esm/main.js");
	} catch {
		m = (await import("jsonc-parser")) as unknown as typeof m;
	}
	useJsonc(typeof m.modify === "function" ? m : m.default!);
}
