import { expect, test } from "bun:test";
import { writeFile } from "node:fs/promises";
import { join } from "node:path";
import {
	ANTIGRAVITY_HOOK_GROUP,
	antigravityHookCommand,
	antigravityHookConfig,
} from "../src/harnesses/antigravity-hook-config.ts";
import { PulsarService } from "../src/service/index.ts";
import { NativeHookProofs } from "../src/service/native-hook-proofs.ts";
import { Store } from "../src/store.ts";
import type { Agent } from "../src/types.ts";
import { withTempDir } from "./helpers.ts";

test("observed hook proofs survive restart only for same config and process birth; turn status follows processStart", () =>
	withTempDir("pulsar-hook-proof-", async (dir) => {
		const config = join(dir, "hooks.json");
		const command = antigravityHookCommand(
			"/tools/bin/node",
			"/with space/dist/cli.js",
		);
		const configured = JSON.stringify({
			[ANTIGRAVITY_HOOK_GROUP]: {
				SessionStart: [{ type: "command", command }],
				PreInvocation: [{ type: "command", command }],
			},
		});
		const store = new Store(":memory:");
		const root: Agent = {
			id: "antigravity:d22ea60b-9231-4ec5-b1c1-f444ffa0924d",
			name: "Fixture",
			harness: "antigravity",
			sessionId: "d22ea60b-9231-4ec5-b1c1-f444ffa0924d",
			pid: 1234,
			cwd: null,
			branch: null,
			project: null,
			tags: [],
			status: "idle",
			model: null,
			activity: null,
			inbound: "accept",
			registered: false,
			reach: "pull",
			lastSeen: 1,
			createdAt: 1,
			meta: { processStart: "actual birth" },
		};
		const custom = {
			...root,
			sessionId: "6c625440-81d2-4531-b36e-5aaea249162a",
			pid: 5678,
		};
		const mkProofs = () =>
			new NativeHookProofs(
				store,
				(apply) => apply(),
				() => false,
				() => antigravityHookConfig(config, command),
			);
		const service = new PulsarService({
			store,
			scan: false,
			machine: "fixture",
		});
		service.registry.idleSettleMs = 0;
		try {
			await writeFile(config, configured);
			const rev = (await antigravityHookConfig(config, command))?.revision;
			expect(rev).toEqual(expect.stringMatching(/\S/));
			const runtime = mkProofs();
			await runtime.refresh();
			expect(runtime.has(root)).toBe(false);
			runtime.observe(root, "actual birth", rev);
			runtime.observe(custom, "actual birth", "other-rev");
			const restarted = mkProofs();
			await restarted.refresh();
			expect([
				restarted.has({ ...root }),
				restarted.has({ ...root, meta: { processStart: "reused PID" } }),
				restarted.has({ ...root, meta: {} }),
				restarted.has({ ...custom }),
			]).toEqual([true, false, false, false]);
			await writeFile(config, "{}");
			await restarted.refresh();
			expect(restarted.has(root)).toBe(false);

			const scan = {
				harness: "antigravity",
				sessionId: root.sessionId,
				pid: 1234,
				cwd: null,
				project: null,
				branch: null,
				tags: [],
				registered: false,
				status: "unknown" as const,
				meta: { processStart: "generation one" },
			};
			const scanned = service.registry.upsert(scan);
			service.registry.noteNativeTurnStatus(scanned, "busy");
			expect(scanned.status).toBe("unknown");
			service.registry.noteNativeHook(
				scanned,
				scan.meta.processStart,
				undefined,
			);
			service.registry.noteNativeTurnStatus(scanned, "busy");
			const refreshed = service.registry.upsert(scan);
			expect(service.registry.view(refreshed).status).toBe("busy");
			service.registry.noteNativeTurnStatus(refreshed, "idle");
			expect(service.registry.view(service.registry.upsert(scan)).status).toBe(
				"idle",
			);
			const replaced = service.registry.upsert({
				...scan,
				meta: { processStart: "generation two" },
			});
			service.registry.noteNativeTurnStatus(refreshed, "busy");
			expect(replaced.status).toBe("unknown");
			service.registry.markGone(replaced);
			expect(service.registry.view(replaced).status).toBe("gone");
		} finally {
			service.stop();
			store.close();
		}
	}));
