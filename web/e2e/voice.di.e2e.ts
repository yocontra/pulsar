import type { Page } from "@playwright/test";
import { expect, test } from "./fixtures.ts";
import { expectToast, isPhone, openComposer } from "./helpers.ts";

interface Speech {
	calls: string[];
	say(...pieces: string[]): void;
	error(code: string): void;
	end(): void;
}

async function fakeSpeech(page: Page, supported = true) {
	await page.addInitScript((ok) => {
		const w = window as unknown as Record<string, unknown>;
		delete w.SpeechRecognition;
		delete w.webkitSpeechRecognition;
		if (!ok) return;
		type Handlers = {
			onresult: ((e: unknown) => void) | null;
			onerror: ((e: unknown) => void) | null;
			onend: (() => void) | null;
		};
		let last: Handlers | null = null;
		const s = {
			calls: [] as string[],
			say: (...pieces: string[]) =>
				last?.onresult?.({ results: pieces.map((t) => [{ transcript: t }]) }),
			error: (code: string) => last?.onerror?.({ error: code }),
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

const speech = <K extends keyof Speech>(
	page: Page,
	op: K,
	...args: Speech[K] extends (...a: infer A) => unknown ? A : []
) =>
	page.evaluate(
		({ op, args }) => {
			const v = (window as unknown as { __speech: Record<string, unknown> })
				.__speech[op];
			return typeof v === "function" ? v(...args) : v;
		},
		{ op, args: args as string[] },
	) as Promise<Speech[K] extends string[] ? string[] : undefined>;

test("dictation appends live, stops cleanly, handles Esc/Send/denied, and hides when unsupported", async ({
	page,
	request,
}) => {
	await fakeSpeech(page);
	const composer = await openComposer(page, request, "name=apparish-auth");
	const input = composer.locator(".composer-input");
	await input.fill("Note:");
	const mic = composer.getByRole("button", { name: "Dictate" });
	await mic.click();
	const stop = composer.getByRole("button", { name: "Stop dictation" });
	await expect(stop).toHaveAttribute("data-state", "listening");
	await speech(page, "say", "fix the login", " bug");
	await expect(input).toHaveValue("Note: fix the login bug");
	await stop.click();
	await expect(
		composer.getByRole("button", { name: "Finish dictation now" }),
	).toHaveAttribute("data-state", "finishing");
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
	await expect(input).toHaveValue("");
	await expect(page.getByText("ship it", { exact: true }).last()).toBeVisible();

	await mic.click();
	await speech(page, "error", "not-allowed");
	await expectToast(page, "Microphone access was denied");

	await fakeSpeech(page, false);
	const c2 = await openComposer(page, request, "name=apparish-auth");
	await expect(
		isPhone()
			? c2.getByRole("button", { name: /^Message options/ })
			: c2.getByRole("button", { name: "Attach files" }),
	).toBeEnabled();
	await expect(c2.getByRole("button", { name: "Dictate" })).toHaveCount(0);
});
