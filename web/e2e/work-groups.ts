import type { Locator } from "@playwright/test";

export async function openWorkGroups(conversation: Locator) {
	const closed = conversation.locator(
		".ds-work-group:not([open]) > summary:visible",
	);
	while (await closed.count()) await closed.first().click();
}

export async function openContainingWorkGroups(tool: Locator) {
	const closed = tool.locator(
		"xpath=ancestor::details[contains(concat(' ', normalize-space(@class), ' '), ' ds-work-group ') and not(@open)]/summary",
	);
	await tool.waitFor({ state: "attached" });
	while (await closed.count()) await closed.first().click();
}

export async function expandWorkGroupsForLayout(conversation: Locator) {
	await conversation
		.locator("details.ds-work-group:not([open])")
		.evaluateAll((groups) => {
			for (const group of groups) (group as HTMLDetailsElement).open = true;
		});
}
