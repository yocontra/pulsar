import { expect, test } from "bun:test";
import { readHosted, viewHosted } from "../src/hosted/providers.ts";

const base = "https://api.cursor.com/v1/agents";
const active = {
	id: "bc-active",
	name: "Update readme",
	status: "ACTIVE",
	latestRunId: "run-latest",
	url: "https://cursor.com/agents/bc-active?token=secret",
	updatedAt: "2026-04-13T18:30:00.000Z",
};
const archived = { ...active, id: "bc-archived", status: "ARCHIVED" };
const fresh = { ...active, id: "bc-fresh", latestRunId: null };

async function withCursor(
	handle: (url: string, options?: RequestInit) => Response,
	check: () => Promise<void>,
) {
	const key = process.env.CURSOR_API_KEY;
	const orig = globalThis.fetch;
	process.env.CURSOR_API_KEY = "fake-key";
	globalThis.fetch = (async (url, opts) =>
		handle(String(url), opts)) as typeof globalThis.fetch;
	try {
		await check();
	} finally {
		globalThis.fetch = orig;
		if (key === undefined) delete process.env.CURSOR_API_KEY;
		else process.env.CURSOR_API_KEY = key;
	}
}

test("Cursor hosted list, opaque cursor pagination, and safe detail metadata", async () => {
	await withCursor(
		(url) =>
			new URL(url).searchParams.get("cursor")
				? Response.json({ items: [archived] })
				: Response.json({
						items: [active, archived, fresh],
						nextCursor: "page+/=",
					}),
		async () => {
			expect(await readHosted("cursor")).toMatchObject({
				state: "ready",
				nextCursor: "page+/=",
				tasks: [
					{
						id: active.id,
						status: "Run status unavailable",
						url: "https://cursor.com/agents/bc-active",
					},
					{ id: archived.id, status: "ARCHIVED", url: null },
					{ id: fresh.id, status: "No run yet" },
				],
			});
			const page = await readHosted("cursor", "page+/=");
			expect(page).toMatchObject({
				state: "ready",
				tasks: [{ id: archived.id }],
			});
			expect(page).not.toHaveProperty("nextCursor");
		},
	);

	const signals: (AbortSignal | null | undefined)[] = [];
	const updatedAt = "2026-04-13T18:45:00.000Z";
	await withCursor(
		(url, opts) => {
			signals.push(opts?.signal);
			if (url === `${base}/${active.id}`) return Response.json(active);
			return Response.json({
				id: active.latestRunId,
				agentId: active.id,
				status: "FINISHED",
				updatedAt,
				result: "private reply",
				git: {
					branches: [
						{ repoUrl: "github.com/example/repo" },
						{ repoUrl: "https://user:private@github.com/example/private" },
					],
				},
			});
		},
		async () => {
			const task = await viewHosted("cursor", active.id);
			expect(task).toMatchObject({
				id: active.id,
				status: "FINISHED",
				canFollowUp: true,
				updatedAt: Date.parse(updatedAt),
				context: "example/repo",
			});
			expect(JSON.stringify(task)).not.toContain("private");
			expect([signals.length, signals[0]]).toEqual([2, signals[1]]);
		},
	);

	await withCursor(
		(url) =>
			url === `${base}/${active.id}`
				? Response.json({
						...active,
						repos: [{ url: "https://github.com/example/configured" }],
					})
				: Response.json({
						id: active.latestRunId,
						agentId: archived.id,
						status: "RUNNING",
					}),
		async () => {
			expect(await viewHosted("cursor", active.id)).toMatchObject({
				id: active.id,
				status: "Run status unavailable",
				context: "example/configured",
			});
		},
	);
});
