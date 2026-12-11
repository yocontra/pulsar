import { agentId, expect, test } from "./fixtures.ts";
import { mockRealtime, openAgent, restoreMock } from "./helpers.ts";

for (const scenario of [
	{
		name: "interrupted shell command",
		input: { command: "printf 'Keep exact spaces  \\n'", cwd: "/repo" },
		interrupted: true,
		draft:
			"Retry the interrupted command in /repo:\n\n    printf 'Keep exact spaces  \\n'",
	},
	{ name: "completed command", input: { command: "printf complete" } },
]) {
	test(`retry draft: ${scenario.name}`, async ({ page, request }) => {
		const id = await agentId(request, "name=apparish-auth");
		await page.route("**/api/v1/events**", (route) =>
			route.fulfill({ contentType: "text/event-stream", body: "" }),
		);
		const ts = Date.now();
		const tool = { name: "Bash", callId: "fixture" };
		const events = [
			{
				id: "prompt",
				ts: ts - 1,
				role: "user",
				kind: "text",
				text: "Review changes",
			},
			{
				id: "call",
				ts,
				role: "assistant",
				kind: "tool_call",
				text: "",
				tool: { ...tool, input: scenario.input },
			},
			{
				id: "result",
				ts,
				role: "tool",
				kind: "tool_result",
				text: "",
				tool: { ...tool, detail: { interrupted: !!scenario.interrupted } },
			},
		];
		await page.route(
			`**/agents/${encodeURIComponent(id)}/transcript*`,
			(route) =>
				route.fulfill({ json: { available: true, cursor: null, events } }),
		);
		let writes = 0;
		page.on("request", (req) => {
			if (
				req.method() === "POST" &&
				/\/(send|command)$/.test(new URL(req.url()).pathname)
			)
				writes++;
		});
		await page.goto(`/#/a/${encodeURIComponent(id)}`);
		const prompt = page
			.getByRole("textbox", { name: "Message", exact: true })
			.last();
		await prompt.fill("Existing text");
		await prompt.blur();
		const card = page.locator('[data-tool="Bash"]');
		const header = card.locator(".ds-tool-head");
		if ((await header.getAttribute("aria-expanded")) !== "true")
			await header.click();
		const retry = card.getByRole("button", {
			name: "Draft retry",
			exact: true,
		});
		if (scenario.draft) {
			await retry.click();
			await expect(prompt).toHaveValue(`Existing text\n\n${scenario.draft}`);
		} else {
			await expect(retry).toHaveCount(0);
			await expect(prompt).toHaveValue("Existing text");
		}
		expect(writes).toBe(0);
	});
}

test("terminal and permission attention use Queue message while draft stays editable", async ({
	page,
	request,
}) => {
	const id = await openAgent(page, request, "name=omp@apparish");
	try {
		const prompt = page
			.getByRole("textbox", { name: "Message", exact: true })
			.last();
		await prompt.fill("This can wait");
		await mockRealtime(request, { action: "terminal", id });
		await expect(
			page.getByRole("button", { name: "Queue message", exact: true }),
		).toBeEnabled();
		await expect(prompt).toHaveValue("This can wait");
		await mockRealtime(request, { action: "status", id, status: "idle" });
		await expect(
			page.getByRole("button", { name: "Send", exact: true }),
		).toBeEnabled();
	} finally {
		await restoreMock(request);
	}
});
