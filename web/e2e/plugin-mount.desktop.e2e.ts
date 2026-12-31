import { agentId, expect, test } from "./fixtures.ts";

const PLUGIN = `export function setup(web) {
	web.slots.register("composer.left", {
		id: "note",
		mount(el) {
			const input = document.createElement("input");
			input.setAttribute("aria-label", "Plugin note");
			el.append(input);
			return () => input.remove();
		},
	});
}`;

test("a plugin that only returns a cleanup keeps its text when the app renders again", async ({
	page,
	request,
}) => {
	await page.route("**/api/plugins/web/extensions", (r) =>
		r.fulfill({
			json: {
				themes: [],
				views: [],
				scripts: [
					{ pluginId: "note", entryUrl: "/note-plugin.js", styleUrls: [] },
				],
			},
		}),
	);
	await page.route("**/note-plugin.js", (r) =>
		r.fulfill({ contentType: "text/javascript", body: PLUGIN }),
	);
	const id = await agentId(request, "name=apparish-auth machine=studio");
	await page.goto(`/#/a/${encodeURIComponent(id)}`);
	const note = page.getByLabel("Plugin note");
	await note.fill("remember this");
	await page.getByLabel("Expect a reply").click();
	await expect(note).toHaveValue("remember this");
});
