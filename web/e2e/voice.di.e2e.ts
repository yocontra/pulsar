import type { Page } from "@playwright/test";
import { expect, test } from "./fixtures.ts";
import { isPhone, openComposer } from "./helpers.ts";

async function fakeSpeech(page: Page, supported = true) {
	await page.addInitScript((ok) => {
		const w = window as unknown as Record<string, unknown>;
		delete w.SpeechRecognition;
		delete w.webkitSpeechRecognition;
		if (!ok) return;
		type Handlers = {
			onresult: ((e: unknown) => void) | null;
			onend: (() => void) | null;
		};
		let last: Handlers | null = null;
		const s = {
			calls: [] as string[],
			say: (...pieces: string[]) =>
				last?.onresult?.({ results: pieces.map((t) => [{ transcript: t }]) }),
			end: () => last?.onend?.(),
		};
		w.__speech = s;
		w.webkitSpeechRecognition = class {
			lang = "";
			continuous = false;
			interimResults = false;
			onresult = null;
			onerror = null;
			onend = null;
			constructor() {
				last = this;
			}
			start() {
				s.calls.push("start");
			}
			stop() {
				s.calls.push("stop");
			}
			abort() {
				s.calls.push("abort");
			}
		};
	}, supported);
}
const speech = (page: Page, op: "calls" | "say" | "end", ...args: string[]) =>
	page.evaluate(
		({ op, args }) => {
			const v = (window as unknown as { __speech: Record<string, unknown> })
				.__speech[op];
			return typeof v === "function" ? v(...args) : v;
		},
		{ op, args },
	);

test("dictation appends live, stops cleanly, handles Esc/Send, and hides when unsupported", async ({
	page,
	request,
}) => {
	await fakeSpeech(page);
	const composer = await openComposer(page, request, "name=apparish-auth");
	const input = composer.locator(".composer-input");
	await input.fill("Note:");
	const mic = composer.getByRole("button", { name: "Dictate" });
	await mic.click();
	await composer.getByRole("button", { name: "Stop dictation" }).waitFor();
	await speech(page, "say", "fix the login", " bug");
	await expect(input).toHaveValue("Note: fix the login bug");
	await composer.getByRole("button", { name: "Stop dictation" }).click();
	expect(await speech(page, "calls")).toEqual(["start", "stop"]);
	await speech(page, "end");
	await expect(mic).toHaveAttribute("aria-pressed", "false");

	await input.fill("Keep this");
	await mic.click();
	await speech(page, "say", "oops");
	await page.keyboard.press("Escape");
	await expect(input).toHaveValue("Keep this");

	await input.fill("");
	await mic.click();
	await speech(page, "say", "ship it");
	await composer
		.getByRole("button", { name: /^(?:Send|Queue message)$/ })
		.click();
	await expect(page.getByText("ship it", { exact: true }).last()).toBeVisible();

	await fakeSpeech(page, false);
	const c2 = await openComposer(page, request, "name=apparish-auth");
	await expect(
		isPhone()
			? c2.getByRole("button", { name: /^Message options/ })
			: c2.getByRole("button", { name: "Attach files" }),
	).toBeEnabled();
	await expect(c2.getByRole("button", { name: "Dictate" })).toHaveCount(0);
});
