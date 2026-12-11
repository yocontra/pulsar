import { afterEach, describe, expect, setSystemTime, test } from "bun:test";
import {
	appendFileSync,
	mkdtempSync,
	rmSync,
	truncateSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
	CONFIRM_MS,
	codexRolloutStatus,
	codexStatuses,
	codexStatusStats,
	QUIET_MS,
	STALE_MS,
} from "../src/harnesses/codex-status.ts";
import { createServiceRig } from "./http-harness.ts";
import { longestLoopBlock } from "./loop-probe.ts";

const T0 = Date.parse("2026-11-18T16:00:00.000Z");
let ordinal = 0;
const ev = (at: number, type: string, extra: object = {}) =>
	`${JSON.stringify({
		timestamp: new Date(at).toISOString(),
		ordinal: ordinal++,
		type: "event_msg",
		payload: { type, turn_id: "t1", root_turn_id: "t1", ...extra },
	})}\n`;
const filler = (at: number, text = "x".repeat(200)) =>
	`${JSON.stringify({
		timestamp: new Date(at).toISOString(),
		ordinal: ordinal++,
		type: "response_item",
		payload: { type: "custom_tool_call_output", call_id: "c", output: text },
	})}\n`;

const dirs: string[] = [];
function rollout(text: string) {
	const dir = mkdtempSync(join(tmpdir(), "pulsar-codex-status-"));
	dirs.push(dir);
	const file = join(dir, "rollout-2026-11-18T16-00-00-thr.jsonl");
	writeFileSync(file, text);
	return file;
}
afterEach(() => {
	setSystemTime();
	for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
});
const fresh = () => Date.now() + 1000;

describe("Codex status from rollout turn events & registry", () => {
	test("started/completed/aborted/empty/quoted, stale app-server checks, 1MB split & truncation", async () => {
		const f1 = rollout(
			ev(T0 - 60_000, "task_started") +
				filler(T0 - 50_000) +
				ev(T0 - 40_000, "task_complete", { last_agent_message: "done" }) +
				ev(T0, "task_started") +
				filler(T0 + 1000),
		);
		expect(await codexRolloutStatus(f1, null, fresh())).toEqual({
			status: "busy",
			since: T0,
		});
		appendFileSync(f1, ev(T0 + 5000, "task_complete"));
		expect(await codexRolloutStatus(f1, null, fresh())).toEqual({
			status: "idle",
			since: T0 + 5000,
		});

		expect(
			await codexRolloutStatus(
				rollout(
					ev(T0, "task_started") +
						ev(T0 + 2, "turn_aborted", { reason: "interrupted" }),
				),
				null,
				fresh(),
			),
		).toEqual({ status: "idle", since: T0 + 2 });
		expect(
			await codexRolloutStatus(rollout(filler(T0)), null, fresh()),
		).toBeNull();
		expect(
			(
				await codexRolloutStatus(
					rollout(
						ev(T0, "task_complete") +
							filler(T0 + 1, ev(T0 + 1, "task_started")),
					),
					null,
					fresh(),
				)
			)?.status,
		).toBe("idle");

		const staleFile = rollout(ev(T0, "task_started") + filler(T0 + 1000));
		const mtime = Date.now();
		expect(
			(await codexRolloutStatus(staleFile, null, mtime + QUIET_MS + 1000))
				?.status,
		).toBe("busy");
		const stale = await codexRolloutStatus(
			staleFile,
			null,
			mtime + STALE_MS + 1000,
		);
		expect(stale?.status).toBe("idle");
		expect(stale!.since).toBeGreaterThanOrEqual(T0);

		let asked = 0;
		const runs = async () => {
			asked++;
			return true;
		};
		const t = mtime + STALE_MS + 2000;
		expect(await codexRolloutStatus(staleFile, runs, t)).toEqual({
			status: "busy",
			since: T0,
		});
		await codexRolloutStatus(staleFile, runs, t + 1000);
		expect(asked).toBe(1);
		await codexRolloutStatus(staleFile, runs, t + CONFIRM_MS);
		expect(asked).toBe(2);
		expect(
			(
				await codexRolloutStatus(
					staleFile,
					async () => false,
					t + 2 * CONFIRM_MS,
				)
			)?.status,
		).toBe("idle");

		const start = ev(T0, "task_started");
		const pattern = '"type":"event_msg","payload":{"type":"task_started"';
		const mid = start.indexOf(pattern) + Math.floor(pattern.length / 2);
		const after = 1024 * 1024 - (start.length - mid);
		expect(
			await codexRolloutStatus(
				rollout(filler(T0 - 1) + start + "z".repeat(after)),
				null,
				fresh(),
			),
		).toEqual({ status: "busy", since: T0 });

		const trunc = rollout(ev(T0, "task_started") + filler(T0 + 1));
		expect((await codexRolloutStatus(trunc, null, fresh()))?.status).toBe(
			"busy",
		);
		truncateSync(trunc, 0);
		appendFileSync(trunc, ev(T0 + 5, "task_complete"));
		expect((await codexRolloutStatus(trunc, null, fresh()))?.status).toBe(
			"idle",
		);
	});

	test("50MB rollout reads incrementally without blocking event loop", async () => {
		const chunk = Array.from({ length: 2000 }, (_, i) => filler(T0 + i)).join(
			"",
		);
		const file = rollout(ev(T0, "task_started"));
		for (let n = 0; n < 50 * 1024 * 1024; n += chunk.length)
			appendFileSync(file, chunk);
		const block = await longestLoopBlock(async () => {
			expect(await codexRolloutStatus(file, null, fresh())).toEqual({
				status: "busy",
				since: T0,
			});
			const read = codexStatusStats.bytes;
			for (let i = 0; i < 20; i++)
				await codexRolloutStatus(file, null, fresh());
			expect(codexStatusStats.bytes).toBe(read);
			const end = ev(T0 + 9000, "task_complete");
			appendFileSync(file, end);
			expect(await codexRolloutStatus(file, null, fresh())).toEqual({
				status: "idle",
				since: T0 + 9000,
			});
			expect(codexStatusStats.bytes - read).toBeLessThan(end.length + 1024);
		});
		expect(block.cpuMs).toBeLessThan(25);
	});

	test("registered Codex agent tracks live status transitions in registry", async () => {
		const rig = createServiceRig({ machine: "t" });
		try {
			setSystemTime(new Date(T0 - 4 * 3600_000));
			const a = rig.seedAgent({
				harness: "codex",
				sessionId: "thr",
				pid: 1,
				cwd: null,
				project: null,
				branch: null,
				registered: true,
			});
			expect(a.status).toBe("unknown");
			setSystemTime();
			const file = rollout(ev(T0, "task_started"));
			const apply = async () => {
				for (const r of await codexStatuses([a], async () => file, null))
					rig.service.registry.applyLiveStatus(r.agent, r.status, r.since);
			};
			await apply();
			expect(rig.service.app.views.row(a)).toMatchObject({
				state: "busy",
				stateSince: T0,
			});
			appendFileSync(file, ev(T0 + 60_000, "task_complete"));
			await apply();
			expect(rig.service.app.views.row(a)).toMatchObject({
				state: "idle",
				stateSince: T0 + 60_000,
			});
		} finally {
			rig.close();
		}
	});
});
