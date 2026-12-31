import { expect, mock, test } from "bun:test";

let engineFails = true;
let langFails = true;
mock.module("shiki", () => ({
	bundledLanguages: { ts: {} },
	createHighlighter: async () => {
		if (engineFails) throw new TypeError("Failed to fetch");
		return {
			loadLanguage: async () => {
				if (langFails) throw new TypeError("Failed to fetch");
			},
			codeToTokens: (code: string) => ({
				tokens: [[{ content: code, offset: 0, color: "red" }]],
			}),
		};
	},
}));
mock.module("shiki/engine/javascript", () => ({
	createJavaScriptRegexEngine: () => ({}),
}));
const { tokenize } = await import("../src/render/highlight.tsx");

test("code gets its colors after a failed download", async () => {
	const color = () => tokenize("let a", "ts").then((l) => l[0]![0]!.color);
	expect(await color().catch(() => "failed")).toBe("failed");
	engineFails = false;
	expect(await color().catch(() => "failed")).toBe("failed");
	langFails = false;
	expect(await color()).toBe("red");
	expect(await tokenize("let a", "nope")).toEqual([
		[{ content: "let a", offset: 0 }],
	]);
});
