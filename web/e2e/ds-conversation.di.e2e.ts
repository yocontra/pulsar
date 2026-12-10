import { expectCleanCopy } from "./copy.ts";
import { agentId, expect, ready, test } from "./fixtures.ts";
import { apiGet, isPhone, mockPost, openAgent } from "./helpers.ts";
import { openContainingWorkGroups } from "./work-groups.ts";

/**
 * The shared conversation (src/session/Transcript.tsx) on one platform:
 * copy, authorship, sans labels with mono targets, highlighted Bash, and a
 * skeleton that leaves the column where the loaded transcript puts it.
 */
test.describe("conversation", () => {
	test.afterEach(async ({ request }) => {
		await mockPost(request, "faults", {});
	});

	test("reads like a chat: authorship, sans labels, highlighted Bash, clean copy", async ({
		page,
		request,
	}) => {
		const phone = isPhone();
		await openAgent(page, request, "name=omp@apparish machine=studio");
		const conv = page.locator(".ds-conv").first();
		await expect(conv.locator(".ev:visible").first()).toBeVisible();
		await expect(conv).toHaveClass(
			phone ? /ds-conv--phone/ : /ds-conv--desktop/,
		);
		await expect(conv.locator(".r-user .ds-author-name").first()).toHaveText(
			"You",
		);
		const peer = conv.locator('[data-pulsar-id="m_ag1"]');
		await expect(peer.locator(".ds-author-name")).toHaveText("codex@apparish");
		await expect(peer.locator(".ds-author-via")).toHaveText("Another agent");
		const card = conv
			.locator('.ev.tool[data-tool="Bash"]:has(.ds-tool-cmd)')
			.first();
		await openContainingWorkGroups(card);
		await expect(card.locator(".ds-tool-verb")).toBeVisible();
		await card.scrollIntoViewIfNeeded();
		const fonts = await card.evaluate((el) => ({
			verb: getComputedStyle(el.querySelector(".ds-tool-verb")!).fontFamily,
			cmd: getComputedStyle(el.querySelector(".ds-tool-cmd")!).fontFamily,
		}));
		expect(fonts.verb).not.toMatch(/mono/i);
		expect(fonts.cmd).toMatch(/mono/i);
		await expect(
			card.locator(".ds-tool-cmd span[style*='--ds-syn']").first(),
		).toBeAttached({ timeout: 15_000 });
		await expectCleanCopy(
			page,
			`${phone ? "phone" : "desktop"} transcript`,
			".ds-conv :is(.ds-author, .ds-tool-verb, .ds-tool-meta, .ds-reason-head, .ds-divider, .ds-working, .ds-system)",
		);
	});

	test("the skeleton holds the column where the transcript lands", async ({
		page,
		request,
	}) => {
		const id = await agentId(request, "name=codex@apparish");
		await ready(page);
		await mockPost(request, "faults", {
			rules: [{ method: "GET", path: `/agents/${id}/transcript`, hold: "t" }],
		});
		await page.goto(`/#/a/${encodeURIComponent(id)}`);
		const skel = page.locator(".transcript-skel");
		await expect(skel).toBeVisible();
		await expect
			.poll(
				async () =>
					(
						await apiGet<{ waiting: number }>(
							request,
							"/api/v1/__mock/held?hold=t",
						)
					).waiting,
			)
			.toBeGreaterThan(0);
		const box = () =>
			page
				.locator(".ds-column")
				.first()
				.evaluate((el) => {
					const r = el.getBoundingClientRect();
					return { x: Math.round(r.x), w: Math.round(r.width) };
				});
		const before = await box();
		await mockPost(request, "faults", {});
		await expect(skel).toHaveCount(0);
		expect(await box()).toEqual(before);
	});
});
