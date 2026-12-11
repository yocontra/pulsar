import { expect, test } from "bun:test";
import { opencode } from "../src/harnesses/opencode.ts";
import type { Scanned } from "../src/harnesses/types.ts";
import {
	agentClient,
	operator,
	registration,
	until,
	withDaemon,
} from "./helpers.ts";

const row = (id: string, meta: Record<string, string>): Scanned => ({
	harness: "opencode",
	sessionId: id,
	pid: null,
	cwd: "/work/oc",
	status: "idle",
	meta,
});

test("OpenCode guessed session stays inbox-only until it connects to Pulsar", () =>
	withDaemon(async ({ daemon }) => {
		const pushed: string[] = [];
		const savedDeliver = opencode.push!.deliver;
		opencode.push!.deliver = async (agent) => {
			pushed.push(agent.sessionId ?? "");
			return { ok: true, via: "fake" };
		};
		const scan = {
			intervalMs: 60_000,
			sessions: () => [
				row("ses_guess", {
					sessionFrom: "folder",
					tuiPid: "4242",
					title: "old",
				}),
				row("ses_live", { sessionFrom: "active", title: "live" }),
			],
		};
		const registry = daemon.service.registry;
		const views = daemon.service.app.views;
		const op = await operator();
		let connected: Awaited<ReturnType<typeof agentClient>> | undefined;
		try {
			await registry.runScan("opencode", scan);
			const guess = registry.get("opencode:ses_guess")!;
			const live = registry.get("opencode:ses_live")!;
			expect([
				guess.reach,
				opencode.push!.canSteer!(guess),
				opencode.canInterrupt!(guess),
				views.row(guess).wake,
				views.row(guess).sessionFrom,
				live.reach,
				opencode.push!.canSteer!(live),
				opencode.canInterrupt!(live),
				views.row(live).wake,
				views.row(live).sessionFrom,
			]).toEqual([
				"pull",
				false,
				false,
				"inbox-only",
				"folder",
				"push",
				true,
				true,
				"wakes",
				undefined,
			]);

			await op.call("send", { to: `agent:${guess.name}`, body: "direct" });
			await op.call("send", { to: "select:*", body: "everyone" });
			await until(() => pushed.includes("ses_live"));
			await new Promise((r) => setTimeout(r, 100));
			expect([
				pushed.includes("ses_guess"),
				daemon.service.store.unreadCount("opencode:ses_guess"),
			]).toEqual([false, 2]);

			connected = await agentClient(
				registration({
					harness: "opencode",
					sessionId: "ses_guess",
					pid: null,
					role: "mcp",
				}),
			);
			expect(views.row(registry.get("opencode:ses_guess")!)).toMatchObject({
				wake: "wakes",
			});
			expect(
				views.row(registry.get("opencode:ses_guess")!).sessionFrom,
			).toBeUndefined();
			expect(registry.get("opencode:ses_guess")!.reach).toBe("push");
		} finally {
			opencode.push!.deliver = savedDeliver;
			connected?.client.close();
			op.close();
		}
	}));
