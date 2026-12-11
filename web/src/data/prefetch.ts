import type { QueryClient } from "@tanstack/react-query";
import { defs, transcriptDef } from "./queries.ts";

export const PREFETCH_FRESH_MS = 15_000;
export const HOVER_MS = 90;
export const MAX_IN_FLIGHT = 2;

export function createPrefetcher(
	client: QueryClient,
	flush: () => Promise<void>,
	watch?: Parameters<typeof transcriptDef>[3],
	stream?: Parameters<typeof transcriptDef>[4],
	followed?: Parameters<typeof transcriptDef>[5],
) {
	let inFlight = 0;
	const recent = new Map<string, number>();
	const speculative = new Set<string>();
	return function prefetchAgent(
		id: string,
		now = Date.now(),
		opening = false,
	): boolean {
		if (opening) {
			const transcript = transcriptDef(
				client,
				id,
				flush,
				watch,
				stream,
				followed,
			);
			if (speculative.delete(id))
				void client.cancelQueries({
					queryKey: transcript.queryKey,
					exact: true,
				});
			void client.prefetchQuery({ ...transcript, staleTime: 0 });
			return true;
		}
		if (!id || inFlight >= MAX_IN_FLIGHT) return false;
		const last = recent.get(id);
		if (last !== undefined && now - last < PREFETCH_FRESH_MS) return false;
		recent.set(id, now);
		if (recent.size > 200) recent.delete(recent.keys().next().value!);
		inFlight++;
		const agent = defs.agent(id);
		const t = transcriptDef(client, id, async () => {});
		const needsTranscript =
			client.getQueryState(t.queryKey)?.fetchStatus !== "fetching";
		if (needsTranscript) speculative.add(id);
		void Promise.allSettled([
			client.prefetchQuery({
				queryKey: agent.queryKey,
				queryFn: agent.queryFn,
				staleTime: PREFETCH_FRESH_MS,
			}),
			needsTranscript &&
				client
					.prefetchQuery({
						queryKey: t.queryKey,
						queryFn: t.queryFn,
						staleTime: PREFETCH_FRESH_MS,
					})
					.finally(() => speculative.delete(id)),
		]).finally(() => {
			inFlight--;
		});
		return true;
	};
}

const agentOf = (t: EventTarget | null): string | null => {
	if (!(t instanceof Element)) return null;
	const el = t.closest<HTMLElement>("[data-agent],[data-prefetch-agent]");
	return el?.dataset.agent ?? el?.dataset.prefetchAgent ?? null;
};

export function installPrefetch(
	doc: Document,
	prefetch: (id: string) => boolean,
) {
	let timer: ReturnType<typeof setTimeout> | undefined;
	let over: string | null = null;
	doc.addEventListener("pointerover", (e) => {
		if (e.pointerType !== "mouse") return;
		const id = agentOf(e.target);
		if (id === over) return;
		over = id;
		clearTimeout(timer);
		if (id) timer = setTimeout(() => prefetch(id), HOVER_MS);
	});
	doc.addEventListener(
		"touchstart",
		(e) => {
			const id = agentOf(e.target);
			if (id) prefetch(id);
		},
		{ passive: true },
	);
	doc.addEventListener("focusin", (e) => {
		const id = agentOf(e.target);
		if (id) prefetch(id);
	});
}
