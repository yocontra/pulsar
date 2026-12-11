import { describe, expect, setSystemTime, test } from "bun:test";
import { EventEmitter } from "node:events";
import { appendFileSync, writeFileSync } from "node:fs";
import type { Socket } from "node:net";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { sseStream } from "../src/federation/sse.ts";
import { PoolState } from "../src/federation/state.ts";
import { pi } from "../src/harnesses/pi.ts";
import { MAX_BACKLOG, readFrames, writeFrame } from "../src/rpc.ts";
import { PulsarService } from "../src/service/index.ts";
import { Store } from "../src/store.ts";
import { callEvent, MAX_PENDING_CALLS } from "../src/transcripts/summary.ts";
import {
	MAX_LIVE_LINE,
	MAX_READ,
	TranscriptTailer,
} from "../src/transcripts/tailer.ts";
import {
	newParseState,
	type TranscriptEvent,
} from "../src/transcripts/types.ts";
import type { Agent } from "../src/types.ts";
import { until, withTempDir } from "./helpers.ts";

describe("memory bounds", () => {
	test("remote prompt routes, writeFrame backlog, sseStream & send-rate log + fullGc", async () => {
		const state = new PoolState();
		state.onApproval = () => {};
		const routes = () =>
			(state as unknown as { approvalAgent: Map<string, string> }).approvalAgent
				.size;
		const peer = state.upsert(
			{
				nodeId: "n",
				name: "b",
				dnsName: "b.x.ts.net",
				userId: "u",
				login: "me",
				tags: [],
				online: true,
			},
			{
				fedProtocol: [1, 1],
				features: [],
				pulsarVersion: "x",
				machineId: "mb",
				name: "b",
			},
			1,
		);
		let seq = 1;
		state.snapshot(peer, "boot", seq, []);
		for (let i = 0; i < 1000; i++)
			state.delta(
				peer,
				"boot",
				++seq,
				[
					{
						id: "x1",
						name: "x1",
						harness: "pi",
						tags: [],
						status: "busy",
						approvals: [
							{
								requestId: `q${i}`,
								tool: "Bash",
								input: { command: "ls" },
								inputHash: "h",
								state: "pending",
								createdAt: 1,
								expiresAt: 2,
							},
						],
					},
				],
				[],
			);
		expect([routes(), state.approvalRecord("mb/q999") !== null]).toEqual([
			1,
			true,
		]);
		state.delta(peer, "boot", ++seq, [], ["x1"]);
		expect(routes()).toBe(0);

		let [destroyed, writes] = [false, 0];
		const sock = {
			destroyed: false,
			writable: true,
			writableLength: 0,
			write: () => {
				writes++;
				return true;
			},
			destroy: () => {
				destroyed = true;
			},
		} as unknown as Socket & { writableLength: number };
		writeFrame(sock, { event: "x", data: 1 });
		sock.writableLength = MAX_BACKLOG + 1;
		writeFrame(sock, { event: "x", data: 1 });
		expect([writes, destroyed]).toEqual([1, true]);

		let [send, stopped] = [
			null as ((e: string, d: unknown) => boolean) | null,
			false,
		];
		const slow = sseStream(
			(s) => {
				send = s;
				return () => {
					stopped = true;
				};
			},
			60_000,
			64 * 1024,
		);
		let sent = 0;
		while (send!("e", "x".repeat(1024)) && sent < 10_000) sent++;
		expect([sent < 100, stopped]).toEqual([true, true]);
		await expect(slow.getReader().read()).rejects.toThrow(/fell behind/);

		const store = new Store(":memory:");
		const service = new PulsarService({ store, scan: false, machine: "m" });
		const mailbox = service.mailbox as unknown as {
			sendLog: Map<string, number[]>;
			recordSend(s: Agent, b: boolean): void;
		};
		try {
			const t0 = Date.now();
			setSystemTime(new Date(t0));
			for (let i = 0; i < 1500; i++)
				mailbox.recordSend({ id: `a${i}`, pid: 10_000 + i } as Agent, false);
			expect(mailbox.sendLog.size).toBeGreaterThan(1500);
			setSystemTime(new Date(t0 + 120_000));
			mailbox.recordSend({ id: "late", pid: 1 } as Agent, false);
			expect(mailbox.sendLog.size).toBe(3);
		} finally {
			setSystemTime();
			service.stop();
			store.close();
		}

		const script = `const { fullGc } = await import(${JSON.stringify(pathToFileURL(join(import.meta.dir, "../src/gc.ts")).href)}); let junk = Array.from({ length: 200_000 }, (_, i) => ({ i, s: "x" + i })); const before = process.memoryUsage().heapUsed; junk = null; fullGc(true); fullGc(); process.stdout.write(String(before - process.memoryUsage().heapUsed));`;
		const r = Bun.spawnSync([
			process.execPath,
			"--input-type=module",
			"-e",
			script,
		]);
		expect([r.exitCode, Number(r.stdout.toString()) > 4 * 1024 * 1024]).toEqual(
			[0, true],
		);
	});

	test("parse state caps pending calls, tailer skips giant lines & readFrames bounds UTF-8", async () => {
		const state = newParseState();
		const base = { id: "e", ts: 0 } as unknown as Parameters<
			typeof callEvent
		>[1];
		for (let i = 0; i < MAX_PENDING_CALLS * 4; i++)
			callEvent(state, base, "write", `c${i}`, { content: "x".repeat(1000) });
		expect([
			state.calls.size,
			state.calls.has(`c${MAX_PENDING_CALLS * 4 - 1}`),
			state.calls.has("c0"),
		]).toEqual([MAX_PENDING_CALLS, true, false]);

		const line = (id: string, text: string) =>
			`${JSON.stringify({ type: "message", id, timestamp: "2026-11-10T12:00:00.000Z", message: { role: "user", content: text } })}\n`;
		await withTempDir("pulsar-mem-tail-", async (dir) => {
			const file = join(dir, "pi.jsonl");
			const tailer = new TranscriptTailer({
				resolve: () => ({
					source: { kind: "file", path: file },
					parse: pi.transcript!.parse,
					cwd: dir,
				}),
				pollMs: 20,
			});
			try {
				writeFileSync(file, "");
				const events: TranscriptEvent[] = [];
				tailer.subscribe("p", (b) => events.push(...b));
				await tailer.ready("p");
				const body = "z".repeat(40_000);
				const count = Math.ceil((MAX_READ * 2.5) / 40_100);
				let text = "";
				for (let i = 0; i < count; i++) text += line(`a${i}`, body);
				text +=
					line("long", "l".repeat(MAX_READ + 10)) +
					line("huge", "h".repeat(MAX_LIVE_LINE + 10)) +
					line("after", "ok");
				appendFileSync(file, text);
				void tailer.poke();
				await until(() => events.some((e) => e.id === "after"), 10_000);
				const ids = events
					.filter((e) => !e.id.startsWith("gap:"))
					.map((e) => e.id);
				expect([
					ids.length,
					ids[count],
					ids.includes("huge"),
					events.some((e) => e.id.startsWith("gap:")),
				]).toEqual([count + 2, "long", false, true]);
			} finally {
				tailer.close();
			}
		});

		const limit = 2 * 1024 * 1024;
		const [header, suffix] = ['{"event":"x","data":"', '"}'];
		const room = limit - header.length - suffix.length;
		const exact = Buffer.from(
			header + "é".repeat(Math.floor(room / 2)) + "x".repeat(room % 2) + suffix,
		);
		const s = Object.assign(new EventEmitter(), {
			destroyed: false,
			setEncoding: () => {},
			destroy() {
				this.destroyed = true;
			},
		});
		let count = 0;
		readFrames(s as unknown as Socket, () => count++);
		s.emit("data", exact.subarray(0, 13));
		s.emit("data", Buffer.concat([exact.subarray(13), Buffer.from("\n")]));
		s.emit("data", Buffer.concat([exact, Buffer.from(" \n{}\n")]));
		expect([count, s.destroyed]).toEqual([1, true]);
	}, 30_000);
});
