import { redactSecrets } from "../../../src/search/redact.ts";
import type { AgentRow } from "../api/types.ts";
import {
	readJsonStorage,
	readStorage,
	writeJsonStorage,
	writeStorage,
} from "../base/storage.ts";
import { navigate } from "../lib/router.ts";

export function conversation(id: string, event?: string) {
	return {
		view: id.includes("/sub:") ? ("subagent" as const) : ("agent" as const),
		id,
		event,
	};
}

const quoteKey = (id: string) => `pulsar:handoff-quote:${id}`;

const sess = () => {
	try {
		return globalThis.sessionStorage ?? null;
	} catch {
		return null;
	}
};

const LINEAGE_VERB = {
	fork: "Forked from",
	spawn: "Spawned by",
	handoff: "Handed off from",
} as const;
export const lineageText = (l: NonNullable<AgentRow["lineage"]>) =>
	`${LINEAGE_VERB[l.kind]} ${l.parentName ?? l.parentId}`;

export function handoffQuote(id?: string): string {
	return id ? (readStorage(quoteKey(id), sess()) ?? "") : "";
}

export function openHandoff(
	id: string,
	event?: string,
	evidence?: { quote: string; catchUpAt: string },
) {
	const quote = evidence && crypto.randomUUID();
	if (quote && evidence)
		writeStorage(quoteKey(quote), redactSecrets(evidence.quote), sess());
	navigate({
		view: "page",
		name: "handoff",
		params: {
			source: id,
			...(event && { event }),
			...(quote && evidence && { quote, catchUpAt: evidence.catchUpAt }),
		},
	});
	if (evidence)
		history.replaceState({ ...history.state, handoffFromReview: true }, "");
}

export type HandoffSource = Pick<
	AgentRow,
	"id" | "name" | "harness" | "machine" | "machineId" | "cwd" | "needsYou"
> &
	Partial<Pick<AgentRow, "address" | "state">>;

export function sameWorkspace(
	source: HandoffSource,
	target: Pick<AgentRow, "machineId" | "cwd">,
) {
	return (
		!!source.machineId &&
		source.machineId === target.machineId &&
		!!source.cwd &&
		source.cwd === target.cwd
	);
}

export interface HandoffDraft {
	source: string;
	event?: string;
	body: string;
	sourceMachine: string;
	sourceCwd: string | null;
}

export interface HandoffLink {
	source: string;
	event?: string;
	destination: string;
}

const key = (id: string) => `pulsar:handoff:${id}`;
const linksKey = "pulsar:handoff:links";
export function saveHandoff(id: string, draft: HandoffDraft) {
	writeJsonStorage(key(id), draft, sess());
}

export function loadHandoff(id: string | undefined): HandoffDraft | null {
	return id
		? readJsonStorage<HandoffDraft | null>(key(id), null, sess())
		: null;
}

export function handoffLinks(): HandoffLink[] {
	const local = readJsonStorage<HandoffLink[] | null>(linksKey, null);
	return local ?? readJsonStorage<HandoffLink[]>(linksKey, [], sess());
}

export function recordHandoff(link: HandoffLink) {
	const previous = handoffLinks();
	writeJsonStorage(
		linksKey,
		[
			link,
			...previous.filter(
				(item) =>
					item.source !== link.source || item.destination !== link.destination,
			),
		].slice(0, 100),
	);
}
