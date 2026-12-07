import { redactSecrets } from "../../../../src/search/redact.ts";
import type { AgentRow } from "../../api/types.ts";
import { navigate } from "../../lib/router.ts";

export function conversation(id: string, event?: string) {
	return {
		view: id.includes("/sub:") ? ("subagent" as const) : ("agent" as const),
		id,
		event,
	};
}

/** Keep selected diff text out of the URL and out of durable storage. */
const quoteKey = (id: string) => `pulsar:handoff-quote:${id}`;

export function handoffQuote(id?: string): string {
	if (!id) return "";
	try {
		return sessionStorage.getItem(quoteKey(id)) ?? "";
	} catch {
		return "";
	}
}

export function openHandoff(
	id: string,
	event?: string,
	evidence?: { quote: string; catchUpAt: string },
) {
	const quote = evidence && crypto.randomUUID();
	if (quote && evidence)
		sessionStorage.setItem(quoteKey(quote), redactSecrets(evidence.quote));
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
	sessionStorage.setItem(key(id), JSON.stringify(draft));
}

export function loadHandoff(id: string | undefined): HandoffDraft | null {
	if (!id) return null;
	try {
		return JSON.parse(
			sessionStorage.getItem(key(id)) ?? "null",
		) as HandoffDraft | null;
	} catch {
		return null;
	}
}

export function handoffLinks(): HandoffLink[] {
	try {
		return JSON.parse(
			localStorage.getItem(linksKey) ??
				sessionStorage.getItem(linksKey) ??
				"[]",
		) as HandoffLink[];
	} catch {
		return [];
	}
}

export function recordHandoff(link: HandoffLink) {
	const previous = handoffLinks();
	try {
		localStorage.setItem(
			linksKey,
			JSON.stringify(
				[
					link,
					...previous.filter(
						(item) =>
							item.source !== link.source ||
							item.destination !== link.destination,
					),
				].slice(0, 100),
			),
		);
	} catch {
		// The sent message still has its source link.
	}
}
