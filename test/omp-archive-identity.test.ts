import { expect, test } from "bun:test";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { openFilesSource } from "../src/harnesses/pi-sessions.ts";
import { archiveAddress } from "../src/service/session-history.ts";
import {
	agentClient,
	operator,
	registration,
	until,
	withDaemon,
	withEnv,
} from "./helpers.ts";

test("open OMP journal overrides stale extension key for archives, delivery, and resume", () =>
	withDaemon(async ({ daemon, home }) => {
		const original = openFilesSource.fn;
		await withEnv({ PI_CODING_AGENT_DIR: home }, async () => {
			const folder = join(home, "sessions", "-work");
			const [oldId, liveId, otherId] = [1, 2, 3].map(
				(n) =>
					`${String(n).repeat(8)}-${String(n).repeat(4)}-4${String(n).repeat(3)}-8${String(n).repeat(3)}-${String(n).repeat(12)}`,
			) as [string, string, string];
			const work = join(home, "work");
			mkdirSync(folder, { recursive: true });
			const file = (id: string) => join(folder, `date_${id}.jsonl`);
			for (const [id, title] of [
				[oldId, "Earlier conversation"],
				[liveId, "Current conversation"],
				[otherId, "Next conversation"],
			] as const)
				writeFileSync(
					file(id),
					`${JSON.stringify({ type: "title", title })}\n${JSON.stringify({ type: "session", id, cwd: work })}\n`,
				);
			const key = (id: string) => `omp:${id}`;
			const store = daemon.service.store;
			store.db
				.prepare("INSERT INTO session_history(id,binding) VALUES (?,?)")
				.run(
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
				const savedName = (id: string) =>
					(
						store.db
							.prepare(
								"SELECT json_extract(binding,'$.name') as name FROM session_history WHERE id=?",
							)
							.get(key(id)) as { name: string } | null
					)?.name;
				await until(() => savedName(oldId) === "Earlier conversation");
				expect([
					savedName(liveId),
					(await daemon.service.app.agent({ kind: "terminal" }, key(liveId)))
						.capabilities?.resume,
				]).toEqual(["Current", false]);
				const queued = await sender.call<{ message: { id: string } }>("send", {
					to: `agent:${agent.id}`,
					body: "For the verified OMP conversation",
					priority: "fyi",
				});
				const inbox = () =>
					session.client.call<{ messages: { id: string }[] }>("inbox", {
						markRead: false,
					});
				expect([
					(await inbox()).messages.map((m) => m.id),
					store.receiptResumeKey(queued.message.id, agent.id),
				]).toEqual([[queued.message.id], key(liveId)]);
				openFilesSource.fn = async () => [];
				await session.client.call("resume_key", { key: key(otherId) });
				expect([archiveAddress(agent), (await inbox()).messages]).toEqual([
					null,
					[],
				]);
				await session.client.call("resume_key", {
					key: key(otherId),
					file: file(otherId),
				});
				expect([
					archiveAddress(agent),
					savedName(liveId),
					savedName(oldId),
					(await inbox()).messages,
				]).toEqual([key(otherId), "Current", "Earlier conversation", []]);
				await session.client.call("resume_key", {
					key: key(liveId),
					file: file(liveId),
				});
				expect((await inbox()).messages.map((m) => m.id)).toEqual([
					queued.message.id,
				]);
			} finally {
				sender.close();
				session.client.close();
				openFilesSource.fn = original;
			}
		});
	}));
