import { expect, test } from "bun:test";
import { readdirSync } from "node:fs";
import { utimes, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { cleanStaleClaudeStatusTemps } from "../src/usage/claude-status.ts";
import { withTempDir } from "./helpers.ts";

test("cleanStaleClaudeStatusTemps removes stale tmp files and keeps fresh and target files", () =>
	withTempDir("pulsar-claude-status-", async (dir) => {
		const target = join(dir, "claude-limits.json");
		const stale = join(dir, "claude-limits.json.tmp-123-old");
		const fresh = join(dir, "claude-limits.json.tmp-456-new");
		const unrelated = join(dir, "other.tmp-123");
		await Promise.all([
			writeFile(target, "{}"),
			writeFile(stale, "{}"),
			writeFile(fresh, "{}"),
			writeFile(unrelated, "{}"),
		]);
		const now = Date.now();
		const oldTime = new Date(now - 120_000);
		await utimes(stale, oldTime, oldTime);

		const removed = await cleanStaleClaudeStatusTemps(target, 60_000, now);
		expect(removed).toBe(1);
		expect(readdirSync(dir).sort()).toEqual([
			"claude-limits.json",
			"claude-limits.json.tmp-456-new",
			"other.tmp-123",
		]);
	}));
