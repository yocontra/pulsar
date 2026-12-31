import { spawn } from "node:child_process";
import { mkdirSync } from "node:fs";
import { createServer } from "node:net";
import { resolve } from "node:path";
import { launch } from "@e2e-dev/core";
import { surfaceOf, web } from "@e2e-dev/web/engine";
import {
	DESKTOP_VIEWPORT,
	IOS_VIEWPORT,
	IPHONE_13_MINI_UA,
} from "../e2e/services.ts";

// The README's screenshots (docs/assets/screenshots/): a small mock pool, the
// phone in Chromium with iPhone 13 mini metrics (750×1624 at 2x) and the
// desktop in Chromium at 1440×900.
// Usage: bun run build:web && bun web/scripts/readme-shots.ts
const DIR =
	process.env.SHOTS_DIR ??
	new URL("../test-results/readme-png/", import.meta.url).pathname;

type Page = ReturnType<NonNullable<ReturnType<typeof surfaceOf>>["page"]>;

function freePort(): Promise<number> {
	return new Promise((ok) => {
		const s = createServer();
		s.listen(0, "127.0.0.1", () => {
			const a = s.address();
			s.close(() => ok(typeof a === "object" && a ? a.port : 0));
		});
	});
}

async function shot(page: Page, name: string) {
	await page.mouse.move(1, 1);
	await page.waitForTimeout(300);
	await page.screenshot({ path: `${DIR}${name}.png` });
}

async function phoneChrome(page: Page) {
	await page.addInitScript(() => {
		const apply = () => {
			const r = document.documentElement.style;
			r.setProperty("font-size", "17px");
			r.setProperty("--sat", "50px");
			r.setProperty("--sab", "34px");
			try {
				localStorage.setItem("pulsar.installHint", "1");
			} catch {}
			if (document.getElementById("__device")) return;
			const fg = matchMedia("(prefers-color-scheme: dark)").matches
				? "#fff"
				: "#000";
			const bar = document.createElement("div");
			bar.id = "__device";
			bar.setAttribute("aria-hidden", "true");
			const el = (css: Partial<CSSStyleDeclaration>, text = "") => {
				const d = document.createElement("div");
				Object.assign(d.style, { position: "absolute", ...css });
				d.textContent = text;
				return d;
			};
			Object.assign(bar.style, {
				position: "fixed",
				inset: "0",
				pointerEvents: "none",
				zIndex: "10000",
			});
			bar.append(
				el(
					{
						top: "15px",
						left: "34px",
						font: "600 16px -apple-system",
						color: fg,
					},
					"9:41",
				),
				el({
					top: "0",
					left: "50%",
					width: "154px",
					height: "31px",
					marginLeft: "-77px",
					background: "#000",
					borderRadius: "0 0 20px 20px",
				}),
				el({
					top: "18px",
					right: "28px",
					width: "24px",
					height: "11px",
					borderRadius: "3px",
					background: fg,
				}),
				el({
					bottom: "8px",
					left: "50%",
					width: "134px",
					height: "5px",
					marginLeft: "-67px",
					borderRadius: "3px",
					background: fg,
				}),
			);
			document.body.append(bar);
		};
		if (document.body) apply();
		else addEventListener("DOMContentLoaded", apply);
	});
}

async function faceId(page: Page) {
	await page.addInitScript(() => {
		const pkc = window.PublicKeyCredential as unknown as {
			isUserVerifyingPlatformAuthenticatorAvailable?: () => Promise<boolean>;
		};
		if (pkc)
			pkc.isUserVerifyingPlatformAuthenticatorAvailable = async () => true;
		try {
			localStorage.setItem("pulsar.passkey", "1");
		} catch {}
	});
}

async function dismissWelcome(page: Page) {
	await page.addInitScript(() => {
		try {
			localStorage.setItem("pulsar.welcome.dismissed.v1", "1");
		} catch {}
	});
}

async function desktopHome(page: Page) {
	await page.goto("/");
	await page.locator('[data-node="m:studio"]').waitFor();
	await page.waitForTimeout(800);
}

async function phoneHome(page: Page) {
	await page.goto("/");
	await page.getByTestId("wall-tile").first().waitFor();
	await page.waitForTimeout(800);
}

mkdirSync(DIR, { recursive: true });
const port = await freePort();
const baseUrl = `http://127.0.0.1:${port}`;
const server = spawn(
	process.execPath,
	[resolve(import.meta.dirname, "../mock/server.ts")],
	{
		cwd: resolve(import.meta.dirname, "../.."),
		env: {
			...process.env,
			PULSAR_MOCK_PORT: String(port),
			PULSAR_MOCK_LIVE: "0",
			PULSAR_MOCK_FEATURES: "approvals",
			PULSAR_MOCK_POOL: "small",
			PULSAR_MOCK_STREAM: "0",
		},
		stdio: "ignore",
	},
);

async function waitReady() {
	for (let i = 0; i < 400; i++) {
		try {
			const r = await fetch(`${baseUrl}/api/v1/hello`);
			if (r.ok) return;
		} catch {}
		await new Promise((r) => setTimeout(r, 50));
	}
	throw new Error("mock server did not start");
}

async function agentId(query: string): Promise<string> {
	const res = await fetch(
		`${baseUrl}/api/v1/agents?selector=${encodeURIComponent(query)}&limit=1`,
		{ headers: { "X-Pulsar": "1" } },
	);
	if (!res.ok) throw new Error(`agents query failed: HTTP ${res.status}`);
	const { items } = (await res.json()) as { items: { id: string }[] };
	if (!items[0]) throw new Error(`no agent for ${query}`);
	return items[0].id;
}

const engine = web({ viewport: DESKTOP_VIEWPORT });
const host = await launch(engine, { app: { url: baseUrl } });
try {
	await waitReady();
	const id = await agentId("name=apparish-auth");
	const session = await host.newSession();
	try {
		const pwBrowser = surfaceOf(engine)?.context().browser();
		if (!pwBrowser) throw new Error("could not access browser instance");

		// Desktop shots
		const dCtx = await pwBrowser.newContext({
			baseURL: baseUrl,
			viewport: DESKTOP_VIEWPORT,
			serviceWorkers: "block",
		});
		try {
			const page = await dCtx.newPage();
			await faceId(page);
			await dismissWelcome(page);
			for (const scheme of ["light", "dark"] as const) {
				await page.emulateMedia({ colorScheme: scheme });
				await desktopHome(page);
				await page.getByRole("navigation", { name: "Agent actions" }).waitFor();
				await page.getByTestId("wall-tile").first().waitFor();
				await page.locator(".d-home-deck .d-card-row").first().waitFor();
				await page.waitForTimeout(900);
				await shot(page, `desktop-home-${scheme}`);
			}
			for (const scheme of ["light", "dark"] as const) {
				await page.emulateMedia({ colorScheme: scheme });
				await desktopHome(page);
				await page.goto(`/#/a/${encodeURIComponent(id)}`);
				await page.locator(".transcript .ev:visible").first().waitFor();
				await page.waitForTimeout(2000);
				await page.evaluate(() => {
					const writes = document.querySelectorAll(
						".ev.tool[data-tool='Write']",
					);
					const write = writes[writes.length - 1];
					for (
						let g = write?.closest(".ds-work");
						g;
						g = g.parentElement?.closest(".ds-work") ?? null
					) {
						const btn = g.querySelector<HTMLElement>(":scope > .ds-work-head");
						if (btn?.getAttribute("aria-expanded") !== "true") btn?.click();
					}
				});
				const write = page.locator(".ev.tool[data-tool='Write']").last();
				if (!(await write.locator(".diff, pre").count()))
					await write.locator("button").first().click();
				await page.waitForTimeout(500);
				const jump = page.getByRole("button", { name: "Jump to latest" });
				if (await jump.isVisible()) await jump.click();
				await page.waitForTimeout(900);
				await shot(page, `desktop-session-${scheme}`);
			}
		} finally {
			await dCtx.close();
		}

		// Phone shots
		const pCtx = await pwBrowser.newContext({
			baseURL: baseUrl,
			viewport: IOS_VIEWPORT,
			deviceScaleFactor: 2,
			userAgent: IPHONE_13_MINI_UA,
			isMobile: true,
			hasTouch: true,
			serviceWorkers: "block",
		});
		try {
			const page = await pCtx.newPage();
			await phoneChrome(page);
			await faceId(page);
			for (const scheme of ["light", "dark"] as const) {
				await page.emulateMedia({ colorScheme: scheme });
				await phoneHome(page);
				await page.getByTestId("agent-wall").waitFor();
				await page.getByTestId("wall-tile").first().waitFor();
				await page.waitForTimeout(900);
				await shot(page, scheme === "light" ? "phone-home" : "phone-home-dark");
			}
			for (const scheme of ["light", "dark"] as const) {
				await page.emulateMedia({ colorScheme: scheme });
				await phoneHome(page);
				await page.goto(`/#/a/${encodeURIComponent(id)}`);
				await page.locator(".transcript .ev:visible").first().waitFor();
				await page.waitForTimeout(1500);
				const jump = page.getByRole("button", { name: "Jump to latest" });
				if (await jump.isVisible()) await jump.click();
				await page.locator(".p-agent .approval-card").scrollIntoViewIfNeeded();
				await page
					.locator(".p-agent .approval-card")
					.evaluate((el) => el.scrollIntoView({ block: "end" }));
				await page.waitForTimeout(900);
				await shot(page, `phone-session-${scheme}`);
			}
		} finally {
			await pCtx.close();
		}
	} finally {
		await session.close();
	}
} finally {
	await host.close();
	server.kill("SIGTERM");
}
