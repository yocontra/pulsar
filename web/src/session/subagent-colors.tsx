import { createContext, lazy, Suspense, useContext } from "react";
import type { TranscriptEvent } from "../api/types.ts";
import { AgentMark } from "../ds/index.ts";
import {
	type AgentColor,
	type ColorRow,
	isAgentColor,
	nameKey,
	resolveColor,
} from "../lib/agent-color.ts";
import { peerFrom } from "./messages.ts";

export interface SubagentColorScope {
	agentId: string | null;
	parentSubId?: string;
	rootSessionId?: string | null;
	rootName?: string;
	senders: ReadonlyMap<string, AgentColor>;
}

const EMPTY: ReadonlyMap<string, AgentColor> = new Map();

export const SubagentColors = createContext<SubagentColorScope>({
	agentId: null,
	senders: EMPTY,
});

export function sendersOf(
	events: readonly TranscriptEvent[],
): ReadonlyMap<string, AgentColor> {
	let out: Map<string, AgentColor> | null = null;
	for (const ev of events) {
		const c = ev.notice?.color;
		if (!isAgentColor(c) || !ev.from) continue;
		out ??= new Map();
		out.set(nameKey(peerFrom(ev.from)), c);
	}
	return out ?? EMPTY;
}

export interface DotProps {
	name?: string | null;
	callId?: string | null;
	knownOnly?: boolean;
	className?: string;
}

const ListedDot = lazy(() =>
	import("./ListedDot.tsx").then((m) => ({ default: m.ListedDot })),
);

const ListedParticipant = lazy(() =>
	import("./ListedDot.tsx").then((m) => ({ default: m.ListedParticipant })),
);

export function MessageParticipant({
	address,
	senderName,
}: {
	address: string;
	senderName?: string;
}) {
	const label = senderName ?? address;
	const className = senderName ? "ds-author-name" : "ds-tool-target mono";
	const scope = useContext(SubagentColors);
	if (
		scope.rootName &&
		(address === scope.rootSessionId || address === scope.agentId)
	)
		return (
			<span className={className} title={address}>
				{scope.rootName}
			</span>
		);
	const fallback = (
		<>
			<AgentMark color={pickColor({ name: label, knownOnly: true }, scope)} />
			<span className={className} title={senderName ? address : undefined}>
				{label}
			</span>
		</>
	);
	return scope.agentId ? (
		<Suspense fallback={fallback}>
			<ListedParticipant
				address={address}
				label={label}
				className={className}
				scope={scope}
				agentId={scope.agentId}
			/>
		</Suspense>
	) : (
		fallback
	);
}

export function SubagentDot(p: DotProps) {
	const scope = useContext(SubagentColors);
	const bare = (
		<AgentMark color={pickColor(p, scope)} className={p.className} />
	);
	return scope.agentId ? (
		<Suspense fallback={bare}>
			<ListedDot {...p} scope={scope} agentId={scope.agentId} />
		</Suspense>
	) : (
		bare
	);
}

export function pickColor(
	p: DotProps,
	scope: SubagentColorScope,
	rows?: ReadonlyArray<ColorRow>,
): AgentColor | null {
	if (p.knownOnly) {
		const key = p.name ? nameKey(p.name) : "";
		const listed =
			(p.callId && rows?.some((r) => r.callId === p.callId)) ||
			(key && rows?.some((r) => nameKey(r.name) === key));
		if (!listed && !(key && scope.senders.has(key))) return null;
	}
	return resolveColor(
		{ ...(rows ? { rows } : {}), senders: scope.senders },
		{ name: p.name ?? null, callId: p.callId ?? null },
	);
}
