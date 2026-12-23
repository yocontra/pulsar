import { rm } from "node:fs/promises";
import {
	acpChildrenIndexPath,
	acpTranscriptPath,
	acpUsagePath,
} from "../harnesses/acp-transcript.ts";
import { refuse } from "../rpc.ts";
import { acpImageDirectory } from "../transcripts/acp-images.ts";
import type { PulsarService } from "./index.ts";
import { OutgoingPreviews } from "./outgoing-previews.ts";
import { protect } from "./sensitive-policy.ts";

export async function protectSession(
	service: PulsarService,
	owner: string,
	id: string,
	revision: number,
) {
	const { registry, sessions, sharing, store } = service;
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
	store.revokeSessionDeliveries(id);
	const path = acpTranscriptPath(harness, sessionId);
	await protect("session", JSON.stringify([harness, sessionId]));
	const done = new Promise<void>((resolve, reject) => {
		if (ext.closed.aborted) return resolve();
		const timeout = setTimeout(
			() => reject(Error("Agent did not disconnect")),
			10000,
		);
		ext.closed.addEventListener(
			"abort",
			() => {
				clearTimeout(timeout);
				resolve();
			},
			{ once: true },
		);
	});
	ext.emit("acp.protect", {});
	for (const c of sessions.forAgent(id))
		if (c !== ext) c.close?.("Session closed");
	registry.markGone(agent);
	registry.delete(id);
	await done;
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
	for (const target of [
		path,
		acpUsagePath(path),
		acpChildrenIndexPath(path),
		acpImageDirectory(path),
	])
		await rm(target, { recursive: true, force: true });
	await new OutgoingPreviews(store).forget(id);
	return { harness, cwd, resume: sessionId };
}
