import { expect, test } from "bun:test";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { openFilesSource } from "../src/harnesses/pi-sessions.ts";
import { archiveAddress } from "../src/service/session-history.ts";
import {
	agentClient,
	operator,
	registration,
	restoreEnv,
	startDaemon,
	until,
} from "./helpers.ts";

test("An open OMP journal overrides a stale extension key for archives, delivery and resume", async () => {
	const { home, daemon, cleanup } = await startDaemon();
	const saved = process.env.PI_CODING_AGENT_DIR;
	process.env.PI_CODING_AGENT_DIR = home;
	const original = openFilesSource.fn;
	const folder = join(home, "sessions", "-work");
	const ids = [
		"11111111-1111-4111-8111-111111111111",
		"22222222-2222-4222-8222-222222222222",
		"33333333-3333-4333-8333-333333333333",
	];
	const [oldId, liveId, otherId] = ids as [string, string, string];
	const work = join(home, "work");
	mkdirSync(folder, { recursive: true });
	const file = (id: string) => join(folder, `date_${id}.jsonl`);
	for (const [id, title] of [
		[oldId, "Earlier conversation"],
		[liveId, "Current conversation"],
		[otherId, "Next conversation"],
	])
		writeFileSync(
			file(id!),
			JSON.stringify({ type: "title", title }) +
				"\n" +
				JSON.stringify({ type: "session", id, cwd: work }) +
				"\n",
		);
	const key = (id: string) => `omp:${id}`;
	const store = daemon.service.store;
	store.db.prepare("INSERT INTO session_history(id,binding) VALUES (?,?)").run(
		key(oldId),
		JSON.stringify({
			name: "Current",
			sessionId: oldId,
			harness: "omp",
			cwd: work,
			meta: { resumeKey: key(oldId) },
		}),
	);
	openFilesSource.fn = async () => [file(liveId)];
	const session = await agentClient(
		registration({
			harness: "omp",
			sessionId: null,
			pid: process.pid,
			role: "extension",
			cwd: work,
			resumeKey: key(oldId),
			name: "Current",
		}),
	);
	const sender = await operator();
	try {
		const agent = daemon.service.registry.get(session.agent.id)!;
		await until(() => archiveAddress(agent) === key(liveId));
		expect(agent.meta.resumeKey).toBe(key(liveId));
		const savedName = (id: string) =>
			(
				store.db
					.prepare(
						"SELECT json_extract(binding,'$.name') as name FROM session_history WHERE id=?",
					)
					.get(key(id)) as { name: string } | null
			)?.name;
		await until(() => savedName(oldId) === "Earlier conversation");
		expect(savedName(liveId)).toBe("Current");
		expect(
			(await daemon.service.app.agent({ kind: "terminal" }, key(liveId)))
				.capabilities?.resume,
		).toBe(false);
		const queued = await sender.call<{ message: { id: string } }>("send", {
			to: `agent:${agent.id}`,
			body: "For the verified OMP conversation",
			priority: "fyi",
		});
		const inbox = () =>
			session.client.call<{ messages: { id: string }[] }>("inbox", {
				markRead: false,
			});
		expect((await inbox()).messages.map(({ id }) => id)).toEqual([
			queued.message.id,
		]);
		expect(store.receiptResumeKey(queued.message.id, agent.id)).toBe(
			key(liveId),
		);
		openFilesSource.fn = async () => [];
		await session.client.call("resume_key", { key: key(otherId) });
		expect(archiveAddress(agent)).toBeNull();
		expect((await inbox()).messages).toEqual([]);
		await session.client.call("resume_key", {
			key: key(otherId),
			file: file(otherId),
		});
		expect(archiveAddress(agent)).toBe(key(otherId));
		expect(savedName(liveId)).toBe("Current");
		expect(savedName(oldId)).toBe("Earlier conversation");
		expect((await inbox()).messages).toEqual([]);
		await session.client.call("resume_key", {
			key: key(liveId),
			file: file(liveId),
		});
		expect((await inbox()).messages.map(({ id }) => id)).toEqual([
			queued.message.id,
		]);
	} finally {
		sender.close();
		session.client.close();
		await daemon.stop();
		openFilesSource.fn = original;
		restoreEnv("PI_CODING_AGENT_DIR", saved);
		cleanup();
	}
});
