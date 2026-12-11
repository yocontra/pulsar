import { useQuery } from "@tanstack/react-query";
import { ArrowUpRightIcon } from "lucide-react";
import { api } from "../api/client.ts";
import type { SubagentRow } from "../api/types.ts";
import { useSubagents } from "../data/index.ts";
import { queryClient } from "../data/runtime.ts";

import { navigate } from "../lib/router.ts";
import { SubagentDot } from "./subagent-colors.tsx";

/**
 * In a parent's transcript, a subagent card's way to the subagent's own
 * page: found by its provider identity or the Task call that started it.
 * Renders nothing until the parent's subagent list names that call.
 */
export function SubagentLink({
	agentId,
	parentSubId,
	callId,
	childKey,
}: {
	agentId: string;
	parentSubId?: string;
	callId?: string;
	childKey?: string;
}) {
	const list = useSubagents(agentId).data;
	const canonicalPath = childKey?.startsWith("/root/");
	const matches = (s: SubagentRow) =>
		s.parentId === agentId &&
		s.parentSubId === (parentSubId ?? null) &&
		(childKey
			? s.id === `${agentId}/sub:${childKey}` ||
				s.parentMessageRecipient === childKey ||
				(canonicalPath && s.codexTaskAddress === childKey)
			: !!callId && s.callId === callId);
	const current = list?.items.filter(matches);
	const history = useQuery(
		{
			queryKey: ["subagent-history", agentId],
			queryFn: () => api.subagents(agentId, true),
			enabled: !!canonicalPath || current?.length === 0,
			staleTime: 60_000,
		},
		queryClient,
	);
	const candidates =
		!canonicalPath && current?.length
			? current
			: history.data?.items.filter(matches);
	const sub = candidates?.length === 1 ? candidates[0] : undefined;
	if (!sub) return null;
	return (
		<button
			type="button"
			className="inline-flex items-center gap-1 my-1 mb-1.5 border-0 bg-transparent p-0 font-inherit text-[12px] text-[var(--d-fg-2,var(--muted-foreground))] cursor-pointer hover:text-foreground hover:underline [&_svg]:size-3"
			data-subagent-link={sub.id}
			onClick={() => navigate({ view: "subagent", id: sub.id })}
		>
			<SubagentDot name={sub.name} callId={sub.callId} />
			Open {sub.name}
			<ArrowUpRightIcon aria-hidden="true" />
		</button>
	);
}
