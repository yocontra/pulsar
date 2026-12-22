import { expect, test } from "bun:test";
import {
	existsSync,
	mkdirSync,
	readdirSync,
	readFileSync,
	statSync,
	truncateSync,
	utimesSync,
	writeFileSync,
} from "node:fs";
import { join } from "node:path";
import { appendLog, daemonLog, flushLog } from "../src/log.ts";
import { withEnv, withTempDir } from "./helpers.ts";

const LOG = join(import.meta.dir, "..", "src", "log.ts");

test("daemon.log moves to one old file at its size limit", () =>
	withTempDir("pulsar-log-", (dir) =>
		withEnv({ PULSAR_HOME: dir }, async () => {
			const log = join(dir, "daemon.log");
			const full = (tag: string) => {
				writeFileSync(log, `${tag}\n`);
				truncateSync(log, 10 << 20);
			};
			daemonLog("small");
			await flushLog();
			expect(existsSync(`${log}.1`)).toBe(false);
			for (const tag of ["first", "second"]) {
				full(tag);
				daemonLog(`after ${tag}`);
				await flushLog();
				expect(readFileSync(log, "utf8")).toMatch(
					new RegExp(`^\\S+ after ${tag}\\n$`),
				);
				expect(statSync(`${log}.1`).size).toBe(10 << 20);
				expect(
					readFileSync(`${log}.1`).subarray(0, tag.length).toString(),
				).toBe(tag);
			}
			expect(
				readdirSync(dir)
					.filter((f) => f.startsWith("daemon.log"))
					.sort(),
			).toEqual(["daemon.log", "daemon.log.1"]);
		}),
	));

test("a log that cannot move still takes lines", () =>
	withTempDir("pulsar-log-", async (dir) => {
		const log = join(dir, "daemon.log");
		mkdirSync(join(`${log}.1`, "busy"), { recursive: true });
		writeFileSync(log, "0123456789\n");
		await appendLog(log, "one\n", 10);
		expect(readFileSync(log, "utf8")).toBe("0123456789\none\n");
		expect(existsSync(`${log}.lock`)).toBe(false);

		// Another process holds the lock, then dies with it.
		const held = join(dir, "held.log");
		writeFileSync(held, "0123456789\n");
		writeFileSync(`${held}.lock`, "");
		await appendLog(held, "two\n", 10);
		expect(readFileSync(held, "utf8")).toBe("0123456789\ntwo\n");
		const old = new Date(Date.now() - 60_000);
		utimesSync(`${held}.lock`, old, old);
		await appendLog(held, "three\n", 10);
		await appendLog(held, "four\n", 10);
		expect(readFileSync(held, "utf8")).toBe("four\n");
		expect(readFileSync(`${held}.1`, "utf8")).toBe("0123456789\ntwo\nthree\n");
	}));

test("several writers lose no line when the log moves", () =>
	withTempDir("pulsar-log-", async (dir) => {
		const log = join(dir, "daemon.log");
		const script = join(dir, "writer.ts");
		const [writers, each, max] = [4, 150, 40_000];
		// 100 bytes a line: 60,000 bytes in all, so exactly one move.
		writeFileSync(
			script,
			`import { appendLog } from ${JSON.stringify(LOG)};
for (let i = 0; i < ${each}; i++)
	await appendLog(${JSON.stringify(log)}, \`\${process.argv[2]}-\${i} \`.padEnd(99, ".") + "\\n", ${max});
`,
		);
		const codes = await Promise.all(
			Array.from(
				{ length: writers },
				(_, w) =>
					Bun.spawn([process.execPath, script, String(w)], {
						stdout: "ignore",
						stderr: "inherit",
					}).exited,
			),
		);
		expect(codes).toEqual(Array(writers).fill(0));
		const [old, current] = [`${log}.1`, log].map((f) =>
			readFileSync(f, "utf8").trimEnd().split("\n"),
		) as [string[], string[]];
		expect(current.length).toBeGreaterThan(0);
		expect([...old, ...current].map((l) => l.split(" ")[0]).sort()).toEqual(
			Array.from({ length: writers }, (_, w) =>
				Array.from({ length: each }, (_, i) => `${w}-${i}`),
			)
				.flat()
				.sort(),
		);
	}));
