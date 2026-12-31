import { type AuditPage, animationsDone, settled } from "./ui-audit.ts";

/** The routes and states of the UI audit. The capture
 * (web/scripts/ui-audit.ts) screenshots every one in six variants. */
export interface AuditIds {
	auth: string;
	some: string[];
}

export interface AuditState {
	name: string;
	path: (ids: AuditIds) => string;
	/** Runs after the route has loaded. */
	act?: (page: AuditPage, phone: boolean) => Promise<void>;
	only?: "desktop" | "phone";
	/** offline: every API call fails. slow: every API call takes 15 s. */
	net?: "offline" | "slow";
	/** Part of the overflow spec in the normal e2e run. */
	main?: boolean;
}

const e = encodeURIComponent;
const H = { "X-Pulsar": "1" };

export async function auditIds(baseUrl: string): Promise<AuditIds> {
	const list = async (query: string) => {
		const res = await fetch(`${baseUrl}/api/v1/agents?${query}`, {
			headers: H,
		});
		if (!res.ok)
			throw new Error(`agents query failed: HTTP ${res.status} (${query})`);
		return ((await res.json()) as { items: { id: string }[] }).items.map(
			(a) => a.id,
		);
	};
	const [auth] = await list(`selector=${e("name=apparish-auth")}&limit=1`);
	if (!auth) throw new Error("the mock has no apparish-auth agent");
	return { auth, some: await list("limit=3") };
}

/** Desktop Settings sections (settings/groups.ts) with the nav label each has
 * in the Settings dialog, for builds without `#/settings/<section>`. */
export const DESKTOP_SETTINGS = {
	general: "General",
	appearance: "Appearance",
	shortcuts: "Shortcuts",
	push: "Notifications",
	"x-agent-activity": "Agent activity",
	voice: "Voice",
	keys: "Proven devices",
	sessions: "Signed-in browsers",
	control: "Agent control",
	machines: "Machines",
	"x-diagnostics": "Diagnostics",
	integrations: "Integrations",
	"x-usage-limits": "Usage limits",
	"x-automations": "Automations",
} as const;

/** Phone Settings sections (mobile/SettingsPage.tsx). A section that a
 * feature registers has the id `x-<id>`. */
export const PHONE_SETTINGS = [
	"push",
	"keys",
	"sessions",
	"machines",
	"x-agent-activity",
	"x-diagnostics",
	"x-usage-limits",
	"x-automations",
	"voice",
	"control",
	"integrations",
] as const;

const visible = (page: AuditPage, selector: string) =>
	page.locator(selector).locator("visible=true");

async function fill(
	page: AuditPage,
	selector: string,
	value: string,
	pick: "first" | "last" = "first",
) {
	const input = visible(page, selector)[pick]();
	await input.waitFor();
	await input.click();
	await input.fill(value);
	await page.waitForTimeout(900);
}

const FILTER =
	'input[placeholder*="Filter" i], ion-searchbar input, input[placeholder*="Search" i]';
const SEARCH =
	'input[type=search], input[placeholder*="Search" i], ion-searchbar input';

async function palette(page: AuditPage, query = "") {
	const dialog = page.getByRole("dialog").first();
	// The first key press is lost when the app does not have focus yet.
	for (let i = 0; i < 3 && !(await dialog.isVisible()); i++) {
		await page.keyboard.press(
			process.platform === "darwin" ? "Meta+k" : "Control+k",
		);
		await dialog.waitFor({ timeout: 2000 }).catch(() => {});
	}
	await dialog.waitFor();
	if (query) await page.keyboard.type(query);
	await page.waitForTimeout(700);
}

/** Scrolls the page's main scroller: the top Ionic page on the phone. */
async function scrollMain(page: AuditPage, phone: boolean, to: number | "end") {
	await page.evaluate(
		async ({ phone, to }) => {
			type Content = HTMLElement & {
				getScrollElement: () => Promise<HTMLElement>;
			};
			let el: HTMLElement | null = null;
			if (phone) {
				const pages = [
					...document.querySelectorAll<Content>(
						".ion-page:not(.ion-page-hidden) ion-content",
					),
				];
				el = (await pages.at(-1)?.getScrollElement()) ?? null;
			}
			el ??=
				[...document.querySelectorAll<HTMLElement>("main *, .d-scroll")]
					.filter(
						(x) =>
							x.scrollHeight > x.clientHeight + 40 &&
							/auto|scroll/.test(getComputedStyle(x).overflowY),
					)
					.sort((a, b) => b.clientWidth - a.clientWidth)[0] ?? null;
			el?.scrollTo(0, to === "end" ? el.scrollHeight : to);
		},
		{ phone, to },
	);
	await page.waitForTimeout(700);
}

async function desktopSection(
	page: AuditPage,
	id: keyof typeof DESKTOP_SETTINGS,
) {
	const nav = page.getByRole("navigation", { name: "Settings sections" });
	// Until the app has `#/settings/<section>`, Settings is a dialog.
	if (!(await nav.isVisible().catch(() => false))) {
		const open = page.getByRole("button", { name: "Settings", exact: true });
		if (
			!(await open
				.first()
				.isVisible()
				.catch(() => false))
		)
			return;
		await open.first().click();
		await nav.waitFor();
	}
	const item = nav.getByRole("button", {
		name: DESKTOP_SETTINGS[id],
		exact: true,
	});
	if (
		(await item.count()) &&
		(await item.getAttribute("aria-current")) !== "true"
	)
		await item.click();
	await page.waitForTimeout(500);
}

const agent = (ids: AuditIds) => `/#/a/${e(ids.auth)}`;

export const AUDIT_STATES: AuditState[] = [
	{ name: "home", path: () => "/", main: true },
	{
		name: "home-scrolled",
		path: () => "/",
		act: (p, phone) => scrollMain(p, phone, phone ? 700 : "end"),
		main: true,
	},
	{
		name: "home-end",
		path: () => "/",
		act: (p, phone) => scrollMain(p, phone, "end"),
		only: "phone",
	},
	{
		name: "tree-filter",
		path: () => "/",
		act: (p) => fill(p, FILTER, "apparish"),
	},
	{
		name: "tree-filter-empty",
		path: () => "/",
		act: (p) => fill(p, FILTER, "zzqqxx"),
	},
	{ name: "needs", path: () => "/#/needs", main: true },
	{
		name: "needs-updates",
		path: () => "/#/needs",
		act: async (p) => {
			await p.getByText("Updates", { exact: true }).first().click();
			await p.waitForTimeout(900);
		},
	},
	{
		name: "needs-filter-empty",
		path: () => "/#/needs",
		act: (p) => fill(p, 'input[placeholder*="Filter" i]', "zzqqxx"),
	},
	{ name: "search", path: () => "/#/search" },
	{
		name: "search-query",
		path: () => "/#/search",
		act: (p) => fill(p, SEARCH, "auth token", "last"),
		main: true,
	},
	{
		name: "settings",
		path: () => "/#/settings",
		act: async (p, phone) => {
			if (!phone) await desktopSection(p, "general");
		},
		main: true,
	},
	...(Object.keys(DESKTOP_SETTINGS) as (keyof typeof DESKTOP_SETTINGS)[]).map(
		(s): AuditState => ({
			name: `settings-${s}`,
			path: () => `/#/settings/${s}`,
			act: async (p, phone) => {
				if (!phone) await desktopSection(p, s);
			},
			...(PHONE_SETTINGS.includes(s as (typeof PHONE_SETTINGS)[number])
				? {}
				: { only: "desktop" as const }),
			main: true,
		}),
	),
	{ name: "catch-up", path: () => "/#/catch-up", main: true },
	{ name: "catch-up-agent", path: (i) => `/#/catch-up/${e(i.auth)}` },
	{ name: "rooms", path: () => "/#/rooms", main: true },
	{ name: "room", path: () => "/#/rooms/swarm-auth-migration", main: true },
	{ name: "flightdeck", path: () => "/#/flightdeck", main: true },
	{ name: "usage", path: () => "/#/usage", main: true },
	{ name: "diagnostics", path: () => "/#/diagnostics", main: true },
	{ name: "new", path: () => "/#/new", main: true },
	{ name: "hosted", path: () => "/#/hosted", main: true },
	{
		name: "broadcast",
		path: () => `/#/broadcast?s=${e("project=apparish")}`,
		main: true,
	},
	{ name: "broadcast-all", path: () => "/#/broadcast" },
	{
		name: "broadcast-results",
		path: () => "/#/broadcast-results/report-one",
		main: true,
	},
	{ name: "ids", path: (i) => `/#/ids?ids=${i.some.map(e).join(",")}` },
	{ name: "node-machine", path: () => `/#/n/${e("m:studio")}` },
	{
		name: "node-project",
		path: () => `/#/n/${e("m:studio/p:apparish")}`,
		main: true,
	},
	{ name: "ask", path: () => "/#/ask" },
	{ name: "prove", path: () => "/#/prove" },
	{ name: "agent", path: agent, main: true },
	{
		name: "agent-top",
		path: agent,
		act: async (p) => {
			await p.evaluate(() => {
				for (const el of document.querySelectorAll("*"))
					if (
						el.scrollHeight > el.clientHeight + 200 &&
						getComputedStyle(el).overflowY !== "visible"
					)
						el.scrollTop = 0;
			});
			await p.waitForTimeout(800);
		},
		main: true,
	},
	{
		name: "agent-composer-typed",
		path: agent,
		act: (p) => fill(p, "textarea", "/"),
	},
	{
		name: "agent-menu",
		path: agent,
		act: async (p) => {
			await visible(
				p,
				'ion-button[aria-label="More"], button[aria-label="More actions"]',
			)
				.last()
				.click();
			await p.waitForTimeout(700);
		},
		main: true,
	},
	{
		name: "agent-git-menu",
		path: agent,
		act: async (p, phone) => {
			await visible(
				p,
				phone
					? "ion-button.g-phone-btn"
					: 'button[aria-label="More git actions"]',
			)
				.last()
				.click();
			await p.waitForTimeout(700);
		},
		main: true,
	},
	{
		name: "agent-model-menu",
		path: agent,
		act: async (p) => {
			await p.getByTestId("model-chip").locator("visible=true").last().click();
			await p.waitForTimeout(700);
		},
		main: true,
	},
	{
		name: "agent-plus-menu",
		path: agent,
		act: async (p) => {
			await p
				.getByRole("button", { name: /^Message options/ })
				.locator("visible=true")
				.last()
				.click();
			await p.waitForTimeout(700);
		},
		only: "phone",
		main: true,
	},
	{ name: "approval", path: (i) => `/#/approval/${e(i.auth)}`, main: true },
	{ name: "file", path: (i) => `/#/file/${e(i.auth)}`, main: true },
	{ name: "changes", path: (i) => `/#/changes/${e(i.auth)}`, main: true },
	{ name: "pr", path: (i) => `/#/pr/${e(i.auth)}`, main: true },
	{
		name: "handoff",
		path: (i) => `/#/handoff?source=${e(i.auth)}`,
		main: true,
	},
	{ name: "notfound", path: () => "/#/does-not-exist" },
	{ name: "agent-missing", path: () => "/#/a/nope-does-not-exist" },
	{
		name: "palette",
		path: () => "/",
		act: (p) => palette(p),
		only: "desktop",
		main: true,
	},
	{
		name: "palette-query",
		path: () => "/",
		act: (p) => palette(p, "auth"),
		only: "desktop",
	},
	{
		name: "palette-nomatch",
		path: () => "/",
		act: (p) => palette(p, "zzqqxx"),
		only: "desktop",
	},
	{
		name: "help",
		path: () => "/",
		act: async (p) => {
			await p.keyboard.press("?");
			await p.waitForTimeout(700);
		},
		only: "desktop",
	},
	{
		name: "tree-context",
		path: () => "/",
		act: async (p) => {
			await p
				.locator('[data-node="m:studio"]')
				.first()
				.click({ button: "right" });
			await p.waitForTimeout(500);
		},
		only: "desktop",
	},
	{ name: "offline", path: () => "/", net: "offline" },
	{ name: "slow", path: () => "/", net: "slow" },
	{ name: "agent-slow", path: agent, net: "slow" },
];

/** Passkey and install-hint flags, and the root font size. Playwright's
 * WebKit is desktop Safari: there `font: -apple-system-body` (styles/ios.css)
 * is 13 px, not the iPhone's 17 px, so the phone variants set the root. */
export async function prepare(page: AuditPage, rootPx?: number) {
	await page.addInitScript((px) => {
		const pkc = window.PublicKeyCredential as unknown as
			| {
					isUserVerifyingPlatformAuthenticatorAvailable?: () => Promise<boolean>;
			  }
			| undefined;
		if (pkc)
			pkc.isUserVerifyingPlatformAuthenticatorAvailable = async () => true;
		try {
			localStorage.setItem("pulsar.passkey", "1");
			localStorage.setItem("pulsar.installHint", "1");
		} catch {}
		if (!px) return;
		const apply = () =>
			document.documentElement?.style.setProperty("font-size", `${px}px`);
		apply();
		document.addEventListener("DOMContentLoaded", apply);
	}, rootPx);
}

/** Opens a state and waits until it is still. Returns the error of the
 * state's action, if it had one (the capture records it; the page stays as it
 * is). */
export async function openState(
	page: AuditPage,
	state: AuditState,
	ids: AuditIds,
	phone: boolean,
): Promise<string | null> {
	if (state.net === "offline") await page.route("**/api/**", (r) => r.abort());
	if (state.net === "slow")
		await page.route("**/api/**", async (r) => {
			await new Promise((done) => setTimeout(done, 15_000));
			await r.continue().catch(() => {});
		});
	// An action that cannot run fails soon; the caller decides what that means.
	page.setDefaultTimeout(8000);
	await page.goto(state.path(ids), { waitUntil: "load" });
	if (state.net) await page.waitForTimeout(2500);
	else {
		await settled(page);
		await page.waitForTimeout(700);
	}
	let error: string | null = null;
	if (state.act)
		try {
			await state.act(page, phone);
		} catch (err) {
			error = String(err).split("\n")[0]!.slice(0, 200);
		}
	await page.mouse.move(1, 1).catch(() => {});
	await Promise.race([
		animationsDone(page).catch(() => {}),
		page.waitForTimeout(3000),
	]);
	return error;
}

export const statesFor = (phone: boolean, mainOnly = false) =>
	AUDIT_STATES.filter(
		(s) =>
			(!s.only || s.only === (phone ? "phone" : "desktop")) &&
			(!mainOnly || s.main),
	);
