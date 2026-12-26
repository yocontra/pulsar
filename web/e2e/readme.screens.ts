import { expect, type Page, test } from "@playwright/test";
import { agentId } from "./fixtures.ts";
import { openContainingWorkGroups } from "./work-groups.ts";

const DIR =
	process.env.SHOTS_DIR ??
	new URL("../test-results/readme-png/", import.meta.url).pathname;

async function shot(page: Page, name: string) {
	await page.mouse.move(1, 1);
	await page.waitForTimeout(300);
	await page.screenshot({ path: `${DIR}${name}.png` });
}

const only = (project: "phone" | "desktop") =>
	test.skip(test.info().project.name !== project);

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

test.describe("readme screens", () => {
	test("desktop home", async ({ page }) => {
		only("desktop");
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
	});

	test("desktop session", async ({ page, request }) => {
		only("desktop");
		await faceId(page);
		const id = await agentId(request, "name=apparish-auth");
		for (const scheme of ["light", "dark"] as const) {
			await page.emulateMedia({ colorScheme: scheme });
			await desktopHome(page);
			await page.goto(`/#/a/${encodeURIComponent(id)}`);
			await page.locator(".transcript .ev:visible").first().waitFor();
			await page.waitForTimeout(2000);
			const write = page.locator(".ev.tool[data-tool='Write']").last();
			await openContainingWorkGroups(write);
			if (!(await write.locator(".diff, pre").count()))
				await write.locator("button").first().click();
			await page.waitForTimeout(500);
			const jump = page.getByRole("button", { name: "Jump to latest" });
			if (await jump.isVisible()) await jump.click();
			await page.waitForTimeout(900);
			await shot(page, `desktop-session-${scheme}`);
		}
	});

	test("phone home", async ({ page }) => {
		only("phone");
		await phoneChrome(page);
		await faceId(page);
		for (const scheme of ["light", "dark"] as const) {
			await page.emulateMedia({ colorScheme: scheme });
			await phoneHome(page);
			await expect(page.getByTestId("agent-wall")).toBeVisible();
			await expect(page.getByTestId("wall-tile").first()).toBeVisible();
			await expect(page.getByTestId("tab-needs")).toHaveAttribute(
				"aria-label",
				/Inbox, \d+/,
			);
			await page.waitForTimeout(900);
			await shot(page, scheme === "light" ? "phone-home" : "phone-home-dark");
		}
	});

	test("phone session", async ({ page, request }) => {
		only("phone");
		await phoneChrome(page);
		await faceId(page);
		const id = await agentId(request, "name=apparish-auth");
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
	});
});
