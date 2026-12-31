import { useSyncExternalStore } from "react";
import { ApiError } from "../api/client.ts";
import type { SubagentRow } from "../api/types.ts";
import { readStorage, sessionStore, writeStorage } from "../base/storage.ts";
import { messagesViaParent } from "../lib/subagents.ts";
import { useAgent } from "./hooks.ts";

const choices = new Map<string, boolean>();
const listeners = new Set<() => void>();
const subscribe = (fn: () => void) => {
	listeners.add(fn);
	return () => {
		listeners.delete(fn);
	};
};

const routeKey = (id: string) => `pulsar.childRoute.${id}`;

function prefersParent(id: string) {
	const current = choices.get(id);
	if (current !== undefined) return current;
	return readStorage(routeKey(id), sessionStore()) === "parent";
}

export function setChildMessageRoute(id: string, parent: boolean) {
	choices.set(id, parent);
	writeStorage(routeKey(id), parent ? "parent" : null, sessionStore());
	for (const notify of listeners) notify();
}

export function useChildMessageRoute(sub: SubagentRow | undefined) {
	const query = useAgent(sub?.parentId ?? null);
	const parent = query.data;
	const missing =
		query.error instanceof ApiError && query.error.code === "not_found";
	const preferred = useSyncExternalStore(
		subscribe,
		() => (sub ? prefersParent(sub.id) : false),
		() => false,
	);
	const optional =
		!!sub?.parentMessageRecipient &&
		!sub.archived &&
		sub.messaging?.mode === "direct" &&
		sub.state !== "done";
	const liveParent =
		parent && parent.id === sub?.parentId
			? parent.status !== "gone" && !parent.archived
			: missing
				? false
				: undefined;
	const canChoose =
		optional &&
		(liveParent === true || (preferred && liveParent === undefined));
	const required = !!sub && messagesViaParent(sub);
	const unavailable =
		!sub?.messaging ||
		!!sub.archived ||
		(required &&
			(liveParent !== true ||
				((sub.harness === "kimi" || sub.harness === "mistral-vibe") &&
					!sub.parentMessageRecipient))) ||
		(optional && preferred && liveParent === undefined);
	return {
		parent,
		parentError: query.isError,
		canChoose,
		forward: canChoose && preferred,
		viaParent: required || (canChoose && preferred),
		unavailable,
	};
}
