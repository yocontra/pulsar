import { redactSecrets } from "../../../src/search/redact.ts";
import type { AgentRow } from "../api/types.ts";
import {
	readJsonStorage,
	readStorage,
	sessionStore,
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

const LINEAGE_VERB = {
	fork: "Forked from",
	spawn: "Spawned by",
	handoff: "Handed off from",
} as const;
export const lineageText = (l: NonNullable<AgentRow["lineage"]>) =>
	`${LINEAGE_VERB[l.kind]} ${l.parentName ?? l.parentId}`;

export function handoffQuote(id?: string): string {
	return id ? (readStorage(quoteKey(id), sessionStore()) ?? "") : "";
}

export function openHandoff(
	id: string,
	event?: string,
	evidence?: { quote: string; catchUpAt: string },
) {
	const quote = evidence && crypto.randomUUID();
	if (quote && evidence)
		writeStorage(
			quoteKey(quote),
			redactSecrets(evidence.quote),
			sessionStore(),
		);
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
	/** What a harness needs that cannot continue the conversation itself. */
	technical: string;
	note: string;
	sourceHarness: string;
	sourceMachine: string;
	sourceCwd: string | null;
}

const key = (id: string) => `pulsar:handoff:${id}`;
export function saveHandoff(id: string, draft: HandoffDraft) {
	writeJsonStorage(key(id), draft, sessionStore());
}

export function loadHandoff(id: string | undefined): HandoffDraft | null {
	return id
		? readJsonStorage<HandoffDraft | null>(key(id), null, sessionStore())
		: null;
}
