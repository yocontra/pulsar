import type { APIRequestContext, Page } from "@playwright/test";
import { agentId, expect, test } from "./fixtures.ts";
import { allow409, withMockSession } from "./helpers.ts";

async function openTerminal(
	page: Page,
	request: APIRequestContext,
	shell = true,
) {
	const id = await agentId(request, "name=apparish-auth machine=studio");
	await withMockSession(page, request);
	await page.evaluate(
		(h) => {
			location.hash = h;
		},
		`/a/${encodeURIComponent(id)}`,
	);
	await page
		.getByRole("button", { name: /^More/i })
		.filter({ visible: true })
		.first()
		.tap();
	await page
		.getByText(/^Project/)
		.last()
		.tap();
	await page.getByText("Terminal", { exact: true }).last().tap();
	const term = page.getByRole("region", { name: "Integrated terminal" });
	// This agent runs outside tmux, so only a separate shell can open.
	if (shell)
		await term.getByRole("button", { name: "New shell", exact: true }).tap();
	return term;
}

test("phone terminal takes typed text after a tap", async ({
	page,
	request,
	errors,
}) => {
	const term = await openTerminal(page, request);
	await expect(term.getByRole("log")).toContainText("pulsar terminal ready");
	const input = term.getByRole("textbox", { name: "Terminal input" });
	// A real tap: the browser sends a mousedown after the pointerup.
	await term.locator(".d-term-screen").tap();
	await expect(input).toBeFocused();
	await page.keyboard.type("echo hi-phone");
	await term.getByRole("button", { name: "Enter" }).tap();
	await expect(input).toBeFocused();
	await expect(term.getByRole("log")).toContainText("hi-phone");
	allow409(errors);
});

test("phone terminal never opens a shell in place of the session", async ({
	page,
	request,
	errors,
}) => {
	const modes: unknown[] = [];
	page.on("request", (r) => {
		if (/\/agents\/[^/]+\/terminals$/.test(r.url()))
			modes.push(r.postDataJSON()?.mode);
	});
	const term = await openTerminal(page, request, false);
	await expect(term.getByRole("alert")).toContainText("in iTerm2 on a Mac");
	expect(modes).toEqual(["attach"]);
	await term.getByRole("button", { name: "Open a new shell" }).tap();
	await expect(term.getByRole("log")).toContainText("pulsar terminal ready");
	expect(modes).toEqual(["attach", "shell"]);
	allow409(errors);
});

test("phone terminal shows each step until the shell has output", async ({
	page,
	request,
	errors,
}) => {
	let release = () => {};
	const held = new Promise<void>((r) => {
		release = r;
	});
	await page.route("**/api/v1/agents/*/terminals", async (route) => {
		await held;
		await route.continue();
	});
	await page.addInitScript(() => {
		const real = window.fetch;
		window.fetch = ((input: RequestInfo | URL, init?: RequestInit) => {
			if (!/\/terminals\/[^/]+\/stream$/.test(String(input)))
				return real(input, init);
			const body = new ReadableStream<Uint8Array>({
				start(c) {
					const send = (event: string, data: object) =>
						c.enqueue(
							new TextEncoder().encode(
								`event: ${event}\ndata: ${JSON.stringify(data)}\n\n`,
							),
						);
					send("ready", { snapshot: "" });
					addEventListener("e2e-output", () =>
						send("data", { chunk: "prompt$ " }),
					);
					addEventListener("e2e-drop", () => c.close());
				},
			});
			return Promise.resolve(new Response(body));
		}) as typeof fetch;
	});
	const term = await openTerminal(page, request);
	const status = term.getByRole("status");
	await expect(status).toHaveText("Opening the terminal…");
	release();
	await expect(status).toHaveText("Starting the shell…");
	await expect(status).toContainText("Still starting the shell", {
		timeout: 10_000,
	});
	await page.evaluate(() => dispatchEvent(new Event("e2e-output")));
	await expect(term.getByRole("log")).toContainText("prompt$");
	await expect(status).toHaveCount(0);
	await expect(term.getByText("Connected", { exact: true })).toBeVisible();
	await page.evaluate(() => dispatchEvent(new Event("e2e-drop")));
	await expect(term.getByRole("alert")).toContainText("connection");
	await expect(term.getByRole("button", { name: "Reconnect" })).toBeVisible();
	allow409(errors);
});

test("phone terminal keys fit in one row, above the keyboard", async ({
	page,
	request,
	errors,
}) => {
	await page.setViewportSize({ width: 375, height: 700 });
	const term = await openTerminal(page, request);
	await expect(term.getByRole("log")).toContainText("pulsar terminal ready");
	await page.evaluate(() => {
		document.documentElement.style.setProperty("--vvh", "400px");
		document.documentElement.toggleAttribute("data-vv", true);
	});
	const keys = term.getByRole("toolbar", { name: "Terminal keys" });
	await expect
		.poll(async () => {
			const b = (await keys.boundingBox())!;
			return Math.round(b.y + b.height);
		})
		.toBe(400);
	const boxes = await keys.getByRole("button").evaluateAll((els) =>
		els.map((el) => {
			const r = el.getBoundingClientRect();
			return { left: r.left, right: r.right, top: r.top, height: r.height };
		}),
	);
	expect(boxes).toHaveLength(9);
	expect(new Set(boxes.map((b) => Math.round(b.top))).size).toBe(1);
	expect(Math.min(...boxes.map((b) => b.left))).toBeGreaterThanOrEqual(0);
	expect(Math.max(...boxes.map((b) => b.right))).toBeLessThanOrEqual(375);
	expect(Math.max(...boxes.map((b) => b.height))).toBeLessThanOrEqual(36);
	allow409(errors);
});

test("a wide character takes two columns on the screen", async ({
	page,
	request,
	errors,
}) => {
	const term = await openTerminal(page, request);
	const log = term.getByRole("log");
	await expect(log).toContainText("pulsar terminal ready");
	await term.locator(".d-term-screen").tap();
	await page.keyboard.insertText("日本|");
	await page.keyboard.insertText(`${"a".repeat(20)}|`);
	await expect(log).toContainText(`日本|${"a".repeat(20)}|`);
	const [wide, narrow] = await log.evaluate((el) => {
		const width = (text: string) => {
			const walk = document.createTreeWalker(el, NodeFilter.SHOW_TEXT);
			for (let n = walk.nextNode(); n; n = walk.nextNode()) {
				const at = n.textContent!.indexOf(text);
				if (at < 0) continue;
				const box = n.parentElement!;
				if (text.length === 1) return box.getBoundingClientRect().width;
				const r = document.createRange();
				r.setStart(n, at);
				r.setEnd(n, at + text.length);
				return r.getBoundingClientRect().width;
			}
			return 0;
		};
		// WebKit rounds the box of a text range, so measure many letters.
		return [width("日"), width("a".repeat(20)) / 10];
	});
	expect(narrow).toBeGreaterThan(0);
	expect(Math.abs(wide! - narrow!)).toBeLessThan(0.2);
	allow409(errors);
});
