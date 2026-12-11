import type { Page } from "@playwright/test";
import { expect, proveInSheet, test } from "./fixtures.ts";
import { setupPasskey } from "./helpers.ts";

type Out = { ok?: boolean; code?: string; message?: string };

const act = (
	page: Page,
	target: { agent?: string; machine?: string },
	params: unknown,
): Promise<Out> =>
	page.evaluate(
		async ({ target, params }) => {
			const h = (
				window as unknown as {
					__pulsarE2E: {
						api: {
							acting: (
								op: string,
								t: object,
								p: unknown,
								send: (a?: unknown) => Promise<unknown>,
							) => Promise<unknown>;
						};
						request: (path: string, init: object) => Promise<unknown>;
					};
				}
			).__pulsarE2E;
			try {
				return (await h.api.acting("git.commit", target, params, (assertion) =>
					h.request("/__mock/acting", {
						method: "POST",
						body: { op: "git.commit", ...target, params, assertion },
					}),
				)) as Out;
			} catch (e) {
				const err = e as { code?: string; message?: string };
				return { code: err.code ?? "error", message: err.message };
			}
		},
		{ target, params },
	);

test("acting ops: Prove Human here, the home node's challenge elsewhere", async ({
	page,
	request,
	context,
}) => {
	await page.addInitScript(() => {
		(window as { __pulsarE2E?: object }).__pulsarE2E = {};
	});
	await setupPasskey(page, request, context);
	expect(
		await act(page, { agent: "m-other/pi:fixer" }, { message: "fix" }),
	).toEqual({ ok: true, op: "git.commit" } as Out);
	expect((await act(page, { machine: "m-other" }, { cwd: "/w" })).ok).toBe(
		true,
	);
	const local = act(page, { agent: "pi:fixer" }, { message: "here" });
	await proveInSheet(page);
	expect((await local).ok).toBe(true);
});
