import { readdir, rm } from "node:fs/promises";
import { basename, dirname, join } from "node:path";
import {
	acpChildrenIndexPath,
	acpTranscriptPath,
	acpUsagePath,
} from "../harnesses/acp-transcript.ts";
import { pidAlive, processStart } from "../processes.ts";
import { refuse } from "../rpc.ts";
import type { Store } from "../store.ts";
import { acpImageDirectory } from "../transcripts/acp-images.ts";
import type { PulsarService } from "./index.ts";
import { OutgoingPreviews } from "./outgoing-previews.ts";
import {
	type PurgeEvent,
	type PurgePhase,
	purgeTransition,
} from "./protect-state.ts";
import { protect } from "./sensitive-policy.ts";

export async function protectSession(
	service: PulsarService,
	owner: string,
	id: string,
	revision: number,
	disconnectMs = 10_000,
) {
	const { registry, sessions, sharing, store } = service;
	const pid = registry.get(id)?.pid;
	const pidStart = pid ? await processStart(pid) : null;
	const agent = registry.get(id);
	if (
		!agent?.sessionId ||
		!agent.cwd ||
		agent.meta.machineId ||
		agent.meta.acpProtect !== "1" ||
		agent.meta.acpResume !== "1" ||
		agent.meta.subagentOf
	)
		refuse(
			"unsupported",
			"This session cannot become sensitive. Only a session that Pulsar started on this machine and can open again can.",
		);
	if (agent.status !== "idle" || service.subagents.observations(id).length)
		refuse(
			"conflict",
			"Wait for the agent and its subagents to finish, then try again.",
		);
	const ext = sessions.extensionFor(id);
	if (!ext)
		refuse(
			"conflict",
			"The session is not connected. Open it, then try again.",
		);
	const { harness, sessionId, cwd } = agent;
	sharing.change(agent, owner, false, revision, owner);
	const pending: PendingPurge = {
		id,
		harness,
		sessionId,
		pid: agent.pid,
		pidStart,
		phase: "waiting",
	};
	save(store, pending);
	store.revokeSessionDeliveries(id);
	await protect("session", JSON.stringify([harness, sessionId]));
	const done = new Promise<boolean>((resolve) => {
		if (ext.closed.aborted) return resolve(true);
		const timeout = setTimeout(() => resolve(false), disconnectMs);
		ext.closed.addEventListener(
			"abort",
			() => {
				clearTimeout(timeout);
				resolve(true);
			},
			{ once: true },
		);
	});
	ext.emit("acp.protect", {});
	for (const c of sessions.forAgent(id))
		if (c !== ext) c.close?.("Session closed");
	registry.markGone(agent);
	registry.delete(id);
	const disconnected = await done;
	advance(store, pending, { type: disconnected ? "disconnected" : "timeout" });
	if (!disconnected) ext.close?.("Session closed");
	await purge(service, pending);
	if (!disconnected)
		refuse(
			"conflict",
			"Pulsar removed the saved data, but the agent did not disconnect. Stop its process on this machine.",
		);
	return { harness, cwd, resume: sessionId };
}

const PURGE_PREFIX = "protect:purge:";

/** Saved until the data is gone and the agent cannot write it again. */
interface PendingPurge {
	id: string;
	harness: string;
	sessionId: string;
	pid: number | null;
	/** Tells the process from a later one with the same pid. */
	pidStart: string | null;
	phase: PurgePhase;
}

function pendingPurges(store: Store): PendingPurge[] {
	return store
		.metaByPrefix(PURGE_PREFIX)
		.map(({ value }) => JSON.parse(value) as PendingPurge);
}

function save(store: Store, p: PendingPurge) {
	store.metaSet(PURGE_PREFIX + p.id, JSON.stringify(p));
}

function advance(store: Store, p: PendingPurge, event: PurgeEvent) {
	p.phase = purgeTransition(p.phase, event) ?? p.phase;
	if (p.phase === "done") store.metaDelete(PURGE_PREFIX + p.id);
	else save(store, p);
}

/** Call once at daemon start, before `continuePurges`. */
export function resumePurges(store: Store) {
	for (const p of pendingPurges(store))
		advance(store, p, { type: "daemon-start" });
}

/** Deletes again for each session whose agent did not disconnect in time. */
export async function continuePurges(service: PulsarService) {
	let failed: unknown;
	for (const p of pendingPurges(service.store)) {
		if (p.phase === "waiting") continue;
		try {
			await protect("session", JSON.stringify([p.harness, p.sessionId]));
			for (const c of service.sessions.forAgent(p.id))
				c.close?.("Session closed");
			const agent = service.registry.get(p.id);
			if (agent) {
				service.registry.markGone(agent);
				service.registry.delete(p.id);
			}
			await purge(service, p);
		} catch (e) {
			failed = e;
		}
	}
	if (failed) throw failed;
}

async function processAlive({ pid, pidStart }: PendingPurge) {
	if (!pid || !pidAlive(pid)) return false;
	const start = pidStart && (await processStart(pid, "background"));
	return !start || start === pidStart;
}

async function purge(service: PulsarService, p: PendingPurge) {
	await deleteSavedData(service, p);
	advance(service.store, p, {
		type: "purged",
		processAlive: p.phase === "lingering" && (await processAlive(p)),
	});
}

async function deleteSavedData(
	service: PulsarService,
	{ id, harness, sessionId }: PendingPurge,
) {
	const { store } = service;
	const path = acpTranscriptPath(harness, sessionId);
	await service.messages.index.forgetAgent(id);
	await service.inspector.forgetAgent(id);
	store.transaction(() => {
		store.run("DELETE FROM session_history WHERE id=?", id);
		for (const table of [
			"agent_summaries",
			"identities",
			"approvals",
			"hitl_requests",
			"turn_checkpoints",
		])
			store.run(`DELETE FROM ${table} WHERE agent_id=?`, id);
		for (const table of [
			"catch_up_turn",
			"catch_up_checkpoint",
			"catch_up_read",
			"catch_up_shown",
			"outgoing_previews",
			"outgoing_media",
		])
			store.run(`DELETE FROM ${table} WHERE agent=?`, id);
		store.run(
			"DELETE FROM uploaded_images WHERE agent IN (?,?)",
			id,
			`preview:${id}`,
		);
		store.run(
			"DELETE FROM receipts WHERE message_id IN (SELECT id FROM messages WHERE from_id=?)",
			id,
		);
		store.run(
			"DELETE FROM messages WHERE from_id=? OR (id IN (SELECT message_id FROM receipts WHERE agent_id=?) AND NOT EXISTS (SELECT 1 FROM receipts WHERE message_id=messages.id AND agent_id<>?))",
			id,
			id,
			id,
		);
		store.run("DELETE FROM receipts WHERE agent_id=?", id);
	});
	const children = (await readdir(dirname(path)).catch(() => []))
		.filter((name) => name.startsWith(`${basename(path)}.`))
		.map((name) => join(dirname(path), name));
	for (const target of [
		path,
		...children,
		acpUsagePath(path),
		acpChildrenIndexPath(path),
		acpImageDirectory(path),
	])
		await rm(target, { recursive: true, force: true });
	await new OutgoingPreviews(store).forget(id);
}
