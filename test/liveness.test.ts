import { expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { ACP_PROVIDERS } from "../src/harness-catalog/acp-catalog.ts";
import { codex } from "../src/harnesses/codex.ts";
import { codexControlSocket } from "../src/harnesses/codex-rpc.ts";
import {
	forgetCodexHost,
	loadedThreads,
} from "../src/harnesses/codex-threads.ts";
import { attachedDriver, DRIVERS } from "../src/harnesses/index.ts";
import { journalOwners } from "../src/harnesses/standalone.ts";
import { freshProcessSnapshot } from "../src/processes.ts";
import { Liveness } from "../src/service/liveness.ts";
import { FakeCodex } from "./codex-fake.ts";
import { restoreEnv } from "./helpers.ts";
import { createServiceRig } from "./http-harness.ts";
import { agentRecord } from "./subagent-fixtures.ts";

test("all adapters preserve connected sessions, isolated hosts survive disconnect, shared editors do not retain ghosts", async () => {
	let connected = true;
	let start = "first";
	const engine = new Liveness(
		{
			support: (a) => attachedDriver(a)?.liveness ?? null,
			connected: () => connected,
			scanned: () => false,
			hostMatches: () => true,
		},
		async () => new Map([[process.pid, { start, args: "fixture" }]]),
	);
	const agents = DRIVERS.map(({ id }) =>
		agentRecord({ id, harness: id, pid: process.pid, sessionId: null }),
	);
	const managed = ACP_PROVIDERS.map(({ id }) =>
		agentRecord({
			id: `managed-${id}`,
			harness: id,
			pid: process.pid,
			meta: { acp: "1" },
		}),
	);
	const rows = [...agents, ...managed];
	expect(
		[...(await engine.judge(rows)).values()].every((v) => v === "alive"),
	).toBe(true);
	connected = false;
	const verdict = await engine.judge(rows);
	for (const a of rows)
		expect([a.id, verdict.get(a.id)]).toEqual([
			a.id,
			["cursor", "vscode"].includes(a.id) ? "dead" : "alive",
		]);
	start = "reused";
	connected = true;
	const reused = await engine.judge(rows);
	for (const a of rows)
		if (!["cursor", "vscode"].includes(a.id))
			expect(reused.get(a.id)).toBe("dead");
});

test("a broken inventory cannot report missing threads as closed", async () => {
	await expect(
		loadedThreads(async () => ({ data: ["one"], nextCursor: "repeat" })),
	).rejects.toThrow("cursor");
	await expect(loadedThreads(async () => ({}))).rejects.toThrow("thread list");
});

test.skipIf(process.platform === "win32")(
	"Codex discovery without MCP, paged results, busy/idle, partial reads, unload and recovery",
	async () => {
		const dir = mkdtempSync(join(tmpdir(), "pcx-"));
		const oldHome = process.env.CODEX_HOME,
			oldPs = process.env.PULSAR_PS;
		process.env.CODEX_HOME = dir;
		const path = codexControlSocket();
		mkdirSync(dirname(path), { recursive: true });
		const server = new FakeCodex(path);
		const rig = createServiceRig();
		const reg = rig.service.registry;
		reg.idleSettleMs = 0;
		const [one, two, child] = [
			crypto.randomUUID(),
			crypto.randomUUID(),
			crypto.randomUUID(),
		] as const;
		let busy = true,
			fail = false;
		server.handlers.set("thread/loaded/list", ({ cursor }) =>
			cursor
				? { data: [{ id: two }, child], nextCursor: null }
				: { data: [...server.loaded], nextCursor: "second" },
		);
		server.handlers.set("thread/read", ({ threadId }) => {
			if (fail && threadId === one) throw new Error("temporarily unavailable");
			return {
				thread: {
					id: threadId,
					parentThreadId: threadId === child ? one : null,
					status: { type: busy ? "active" : "idle" },
				},
			};
		});
		process.env.PULSAR_PS = join(dir, "ps");
		writeFileSync(
			process.env.PULSAR_PS,
			"#!/bin/sh\necho '" +
				process.pid +
				" 1 codex app-server --listen unix://'\n",
			{ mode: 0o755 },
		);
		const scan = async () => {
			forgetCodexHost();
			await reg.runScan("codex", codex.scan!);
			await reg.reconcileLiveness();
		};
		const state = (id: string) => reg.get(`codex:${id}`)?.status;
		try {
			await server.listen();
			await freshProcessSnapshot(0);
			server.loaded.add(one);
			let published = false;
			await reg.runScan("codex", {
				...codex.scan!,
				async sessions(known, publish) {
					return codex.scan!.sessions(known, async (rows) => {
						await publish!(rows);
						expect([state(one), state(two), state(child)]).toEqual([
							"busy",
							"busy",
							undefined,
						]);
						published = true;
					});
				},
			});
			expect(published).toBe(true);
			await scan();
			expect([state(one), state(two), state(child)]).toEqual([
				"busy",
				"busy",
				undefined,
			]);
			fail = true;
			busy = false;
			await scan();
			expect([state(one), state(two)]).toEqual(["busy", "idle"]);
			server.loaded.delete(one);
			await scan();
			expect([state(one), state(two)]).toEqual(["gone", "idle"]);
			fail = false;
			server.loaded.add(one);
			await scan();
			expect(state(one)).toBe("idle");
			expect(server.calls.some((c) => c.method === "thread/resume")).toBe(
				false,
			);
		} finally {
			rig.close();
			await server.close();
			forgetCodexHost();
			restoreEnv("CODEX_HOME", oldHome);
			restoreEnv("PULSAR_PS", oldPs);
			rmSync(dir, { recursive: true, force: true });
		}
	},
);

test("batched discovery keeps journal ownership and ambiguity per process", () => {
	const owners = journalOwners(
		"p21\nn/root/a.jsonl\nn/root/a.jsonl\np22\nn/root/a.jsonl\nn/root/b.jsonl\np23\nn/other/c.jsonl\nn/root/data.db",
		"/root/",
	);
	expect(owners).toEqual(
		new Map([
			[21, new Set(["/root/a.jsonl"])],
			[22, new Set(["/root/a.jsonl", "/root/b.jsonl"])],
		]),
	);
});
