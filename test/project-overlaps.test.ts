import { expect, test } from "bun:test";
import { realpathSync } from "node:fs";
import { join } from "node:path";
import { Lookup } from "../src/service/lookup.ts";
import type { Transcripts } from "../src/service/transcripts.ts";
import type { Views } from "../src/service/views.ts";
import { g } from "./git-repo.ts";
import { withTempDir } from "./helpers.ts";

test("overlaps distinguish shared paths, linked worktrees, and unrelated repositories", () =>
	withTempDir("pulsar-overlap-", async (rawBase) => {
		const base = realpathSync(rawBase);
		const repo = join(base, "main"),
			sibling = join(base, "worktree"),
			other = join(base, "clone");
		for (const dir of [repo, other]) g(base, "init", "-q", dir);
		g(repo, "commit", "--allow-empty", "-qm", "Initial");
		g(repo, "worktree", "add", "--detach", "-q", sibling);
		const rows = [repo, repo, sibling, other].map((cwd, i) => ({
			id: `codex:${i}`,
			name: `Agent ${i}`,
			project: "shared",
			cwd,
			machineId: "host",
			machine: "Home",
		}));
		const lookup = new Lookup({
			views: { rows: () => rows } as unknown as Views,
			transcripts: {} as Transcripts,
		});
		lookup.workFor = async (row) => ({
			lastText: null,
			lastTextAt: null,
			touches: [
				{
					path: join(row.cwd!, "file.ts"),
					event: `event-${row.id}`,
					verb: "Edited",
					at: 1,
				},
			],
		});
		const result = await lookup.overlaps("shared", undefined, {
			kind: "terminal",
		});
		expect(
			result.items.map((item) => item.agents.map((a) => a.id).sort()),
		).toEqual([["codex:0", "codex:1"]]);
		expect(result.counterparts).toHaveLength(1);
		expect(result.counterparts[0]?.agents.map((a) => a.event).sort()).toEqual([
			"event-codex:0",
			"event-codex:1",
			"event-codex:2",
		]);
	}));
