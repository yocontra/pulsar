import type { SessionUpdate, SubagentUpdate } from "@agentclientprotocol/sdk";
import { hash } from "./acp-child-index.ts";
import type { AcpChildReplay } from "./acp-child-replay.ts";
import type { AcpChildren } from "./acp-children.ts";

import { VIBE_CHILD_ID, vibeAgentPath } from "./vibe-child-address.ts";

export function vibeSpawnId(update: SessionUpdate) {
	if (
		update.sessionUpdate !== "tool_call_update" ||
		update.status !== "completed"
	)
		return;
	const meta = update._meta;
	if (
		meta?.effect_kind !== "subagent" ||
		!["agents.spawn", "subagent.spawn"].includes(String(meta.tool_name))
	)
		return;
	const id = meta.child_session_id;
	return typeof id === "string" && VIBE_CHILD_ID.test(id) ? id : undefined;
}

export function applyVibeChild(
	root: string,
	session: string,
	update: SessionUpdate,
	children: AcpChildren,
	replay: AcpChildReplay,
) {
	if (session !== root || update.sessionUpdate !== "session_info_update")
		return false;
	const raw = update._meta?.["pulsar.vibe.child"];
	if (!raw || typeof raw !== "object" || Array.isArray(raw)) return false;
	const { id, name, status, messages } = raw as Record<string, unknown>;
	if (typeof id !== "string" || !VIBE_CHILD_ID.test(id)) return true;
	if (!Array.isArray(messages)) {
		const path = vibeAgentPath(name);
		const title = path?.slice(6);
		let state: SubagentUpdate["state"];
		if (status === "running" || status === "blocked")
			state = { state: "running" };
		else if (status === "idle" || status === "archived" || status === "failed")
			state = { state: "idle" };
		else return true;
		children.update(
			root,
			{
				sessionUpdate: "subagent_update",
				sessionId: id,
				...(title
					? { title }
					: !children.announced(id) && { title: "Vibe child" }),
				state,
			},
			() => {},
		);

		children.setParentMessagePath(
			id,
			status === "archived" || status === "failed" ? undefined : path,
		);

		return true;
	}
	if (!children.ownedBy(id, root)) return true;
	for (const item of messages.slice(0, 100)) {
		if (!item || typeof item !== "object") continue;
		const { id: part, at, role, text } = item;
		if (
			typeof part !== "string" ||
			!part ||
			part.length > 512 ||
			(role !== "user" && role !== "assistant") ||
			typeof text !== "string" ||
			!text ||
			text.length > 131072 ||
			!Number.isSafeInteger(at) ||
			at <= 0
		)
			continue;
		const event = `acp:native:${hash(part)}`;
		if (replay.has(id, event)) continue;
		children.recordNativeText(id, part, role, text, at);
		replay.remember(id, event);
	}
	return true;
}
