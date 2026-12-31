import { expect, test } from "bun:test";
import { mkdir, writeFile } from "node:fs/promises";
import { join } from "node:path";
import {
	type AcpSteerHost,
	type AcpSteerTurn,
	keepsMessage,
	type SteerOutcome,
	steerDirac,
} from "../src/harnesses/acp-steering.ts";
import { withTempDir } from "./helpers.ts";

test("only a requeued or pending message stays with the session", () => {
	const table: Record<SteerOutcome, boolean> = {
		requeued: true,
		pending: true,
		injected: false,
		uncertain: false,
		failed: false,
		withdrawn: false,
	};
	for (const [outcome, keeps] of Object.entries(table))
		expect([outcome, keepsMessage(outcome as SteerOutcome)]).toEqual([
			outcome,
			keeps,
		]);
});

test("a Dirac message fails when the session closes during its reservation", () =>
	withTempDir("dirac-close-", async (dir) => {
		const sessionId = "11111111-1111-4111-8111-111111111111";
		const configs = join(dir, "acp-session-runtime-configs");
		await mkdir(configs);
		await writeFile(
			join(configs, `${sessionId}.json`),
			JSON.stringify({ taskId: "1", cwd: dir }),
		);
		const receipts: unknown[][] = [];
		const turn = {
			prompt: { text: "first" },
			providerPromptInFlight: true,
			cancelled: false,
		} as AcpSteerTurn;
		const host = {
			stopping: false,
			turn,
			sessionId,
			connection: {},
			options: { harness: "dirac", cwd: dir, env: { DIRAC_DATA_DIR: dir } },
			queue: [{ text: "urgent", messageId: "m1", urgent: true }],
			received: new Set(["m1"]),
			receipt: (...args: unknown[]) => receipts.push(args),
			daemon: {
				call: async () => {
					host.stopping = true;
					throw new Error("daemon connection closed");
				},
			},
		};
		await steerDirac(host as unknown as AcpSteerHost, 0, turn);
		expect(receipts).toEqual([
			["m1", false, "Session closed before whisper submission"],
		]);
		expect([...host.received]).toEqual([]);
	}));
