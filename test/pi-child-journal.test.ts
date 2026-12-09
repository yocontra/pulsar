import { expect, test } from "bun:test";
import { randomUUID } from "node:crypto";
import { appendFile, mkdir, open, rename, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { Daemon } from "../src/daemon.ts";
import { PiJournalIndex } from "../src/harnesses/pi-child-journal.ts";
import { socketPathFor } from "../src/paths.ts";
import {
	agentClient,
	registration,
	restoreEnv,
	startDaemon,
} from "./helpers.ts";

const line = (value: unknown) => `${JSON.stringify(value)}\n`;
const record = (
	key: string,
	file: string,
	timestamp: number,
	result?: string,
) =>
	line({
		type: "custom",
		customType: "subagents:record",
		data: {
			id: key,
			type: "same name",
			result,
			sessionFile: file,
			status: "completed",
			startedAt: timestamp,
			completedAt: timestamp,
		},
	});

test("pi child metadata is indexed across appends, partial rows, replacement, and truncation", async () => {
	const { daemon, home, cleanup } = await startDaemon();
	const path = join(home, "journal");
	const readKeys: string[] = [];
	const save = (row: Record<string, unknown>) => {
		readKeys.push(String(row.id));
		return { id: row.id };
	};
	let index = new PiJournalIndex(daemon.store.db);
	const scan = async () => {
		const f = await open(path, "r");
		try {
			await index.update(f, path, save);
		} finally {
			await f.close();
		}
	};
	try {
		await writeFile(
			path,
			record("old", "z", 1, `escaped ${'\\"'.repeat(80000)}`),
		);
		await scan();
		await scan();
		expect(readKeys).toEqual(["old"]);
		const part = record("new", "z", 1);
		await appendFile(path, part.slice(0, -2));
		await scan();
		expect(index.records(path, "new")).toEqual([]);
		// The parser can leave RAM while the incomplete record waits for its newline.
		index = new PiJournalIndex(daemon.store.db);
		await appendFile(path, part.slice(-2));
		await scan();
		expect(readKeys).toEqual(["old", "new"]);
		expect(index.records(path, "old")).toEqual([{ id: "old" }]);
		await writeFile(path, record("truncated", "", 2));
		await scan();
		expect(index.records(path).map((x) => x.id)).toEqual(["truncated"]);
		await writeFile(`${path}.new`, record("replacement", "", 3));
		await rename(`${path}.new`, path);
		await scan();
		expect(index.records(path).map((x) => x.id)).toEqual(["replacement"]);
	} finally {
		await daemon.stop();
		cleanup();
	}
});

test("old exact pi child links survive a long journal, the list limit, and a daemon restart", async () => {
	const previous = process.env.PI_CODING_AGENT_DIR;
	const { daemon: first, home, cleanup } = await startDaemon();
	let daemon = first;
	process.env.PI_CODING_AGENT_DIR = home;
	const dir = join(home, "sessions", "--work--");
	await mkdir(dir, { recursive: true });
	const rootId = randomUUID(),
		root = join(dir, `native_${rootId}.jsonl`),
		now = Date.now();
	const children = Array.from({ length: 210 }, (_, i) => ({
		key: `abcd1234-1234-${(0x400 + i).toString(16)}`,
		id: randomUUID(),
	}));
	const paths = children.map((c) => join(dir, `native_${c.id}.jsonl`));
	await Promise.all(
		children.map((c, i) =>
			writeFile(
				paths[i]!,
				line({ type: "session", id: c.id, parentSession: root, cwd: home }) +
					line({
						type: "message",
						id: "msg",
						timestamp: new Date().toISOString(),
						message: {
							role: "user",
							content: [{ type: "text", text: `private ${c.id}` }],
						},
					}),
			),
		),
	);
	await writeFile(
		root,
		line({ type: "session", id: rootId, cwd: home }) +
			record(children[0]!.key, paths[0]!, now, "x".repeat(3 * 1024 * 1024)) +
			children
				.slice(1)
				.map((c, i) => record(c.key, paths[i + 1]!, now + i + 1))
				.join(""),
	);
	let parent: Awaited<ReturnType<typeof agentClient>> | undefined;
	try {
		for (const pid of [process.pid, process.pid + 100]) {
			if (pid !== process.pid) {
				await daemon.stop();
				daemon = new Daemon({
					socket: socketPathFor(home),
					db: join(home, "pulsar.db"),
					scan: false,
					remote: { mode: "off" },
				});
				expect(await daemon.start()).toBe(true);
			}
			parent = await agentClient(
				registration({
					harness: "pi",
					sessionId: null,
					pid,
					role: "extension",
					resumeKey: `pi:${rootId}`,
				}),
			);
			const id = `${parent.agent.id}/sub:${children[0]!.key}`;
			const list = await daemon.service.subagents.list(parent.agent.id);
			expect(list.items.length).toBe(200);
			expect(list.items.some((c) => c.id === id)).toBe(false);
			const archived = await daemon.service.subagents.get(id);
			expect(archived.piResumeSessionId).toBe(children[0]!.id);
			const page = await daemon.service.transcripts.page(id);
			expect(
				page.events.some((e) => e.text.includes(`private ${children[0]!.id}`)),
			).toBe(true);
			if (pid === process.pid) {
				const key = "abce1234-1234-400",
					sdk = randomUUID(),
					file = join(dir, `native_${sdk}.jsonl`);
				await parent.client.call("pi.child", {
					action: "started",
					key,
					name: "same name",
				});
				await writeFile(
					file,
					line({ type: "session", id: sdk, parentSession: root, cwd: home }),
				);
				await parent.client.call("pi.child", { action: "finished", key });
				// Native completion can reach Pulsar before the manager appends its saved record.
				await appendFile(root, record(key, file, Date.now()));
				const saved = await daemon.service.subagents.get(
					`${parent.agent.id}/sub:${key}`,
				);
				expect(saved.piResumeSessionId).toBe(sdk);
				expect(saved.hasTranscript).toBe(true);
			}
			parent.client.close();
			parent = undefined;
		}
	} finally {
		parent?.client.close();
		restoreEnv("PI_CODING_AGENT_DIR", previous);
		await daemon.stop();
		cleanup();
	}
});
