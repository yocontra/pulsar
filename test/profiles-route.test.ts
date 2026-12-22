import { afterEach, describe, expect, test } from "bun:test";
import type { AgentProfile } from "../src/http/wire/ops.ts";
import { createHttpRig } from "./http-harness.ts";

describe("PATCH /profiles/:id", () => {
	const cleanups: Array<() => Promise<void> | void> = [];
	afterEach(async () => {
		for (const fn of cleanups.splice(0)) await fn();
	});

	test("keeps stored values for absent keys and clears on null", async () => {
		const rig = await createHttpRig({
			owner: "me@example.com",
			node: "studio",
		});
		cleanups.push(rig.close);
		const full = {
			name: "reviewer",
			harness: "claude",
			model: "opus",
			effort: "high",
			mode: "plan",
			worktree: true,
			copyEnv: false,
			tags: ["role:reviewer"],
			promptPrefix: "Review this:",
			setupCmd: "bun install",
		};
		const created = await rig.post<{ profile: AgentProfile }>(
			"/profiles",
			full,
		);
		expect(created.status).toBe(200);
		const path = `/profiles/${created.body.profile.id}`;
		const patch = (body: unknown) =>
			rig.json<{ profile: AgentProfile }>(path, {
				method: "PATCH",
				body: JSON.stringify(body),
			});

		// The web Settings form has no model or mode field and omits both.
		const renamed = await patch({ name: "reviewer-2", effort: "low" });
		expect(renamed.status).toBe(200);
		expect(renamed.body.profile).toMatchObject({
			...full,
			name: "reviewer-2",
			effort: "low",
		});

		const cleared = await patch({
			name: "reviewer-2",
			model: null,
			tags: [],
			worktree: false,
		});
		expect(cleared.body.profile).toMatchObject({
			...full,
			name: "reviewer-2",
			effort: "low",
			model: null,
			tags: [],
			worktree: false,
		});

		// POST stays a full replace.
		const replaced = await rig.post<{ profile: AgentProfile }>("/profiles", {
			name: "reviewer-2",
		});
		expect(replaced.body.profile).toMatchObject({
			id: created.body.profile.id,
			model: null,
			mode: null,
			effort: null,
			copyEnv: true,
		});
	});
});
