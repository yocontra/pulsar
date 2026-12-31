import {
	focusManager,
	onlineManager,
	QueryClient,
} from "@tanstack/react-query";
import { ApiError, api, openEvents } from "../api/client.ts";
import type { TranscriptEvent } from "../api/types.ts";
import { LiveSync } from "./live.ts";
import { createPrefetcher, installPrefetch } from "./prefetch.ts";

export function createQueryClient() {
	return new QueryClient({
		defaultOptions: {
			queries: {
				staleTime: 1000,
				gcTime: 5 * 60_000,
				refetchOnWindowFocus: true,
				refetchOnReconnect: true,
				refetchIntervalInBackground: false,
				retry: (n, err) =>
					n < 1 && !(err instanceof ApiError && err.kind === "http"),
				retryDelay: 500,
			},
			mutations: { retry: false },
		},
	});
}

export const queryClient = createQueryClient();

export const live = new LiveSync({
	client: queryClient,
	transport: openEvents,
	subscribe: (id, sub) => api.subscribe(id, sub).then((reply) => reply.ok),
	frame: (fn) =>
		typeof requestAnimationFrame === "function"
			? requestAnimationFrame(fn)
			: setTimeout(fn, 16),
});

export const watchTranscript = (
	agentId: string,
	fn: (events: TranscriptEvent[]) => void,
): (() => void) =>
	live.on("transcript", (v) => {
		if (v.agentId === agentId) fn(v.events);
	});

export const followedTranscript = (streamId: string, agentId: string) => {
	void live.followedTranscript(streamId, agentId);
};

export const prefetchAgent = createPrefetcher(
	queryClient,
	() => live.flush(),
	watchTranscript,
	(id) => live.streamFor(id, true),
	followedTranscript,
);

const HIDDEN_CLOSE_MS = 10_000;
const STALE_RESUME_MS = 20_000;
let started = false;

export function startLive(stream = true) {
	if (started) return;
	started = true;
	queryClient.mount();
	if (!stream) return;
	live.start();
	if (typeof document === "undefined") return;
	installPrefetch(document, prefetchAgent);
	let hideTimer: ReturnType<typeof setTimeout> | undefined;
	let hiddenAt: number | null = null;
	document.addEventListener("visibilitychange", () => {
		clearTimeout(hideTimer);
		if (document.hidden) {
			hiddenAt = Date.now();
			hideTimer = setTimeout(() => live.stop(), HIDDEN_CLOSE_MS);
		} else {
			const awayMs = hiddenAt !== null ? Date.now() - hiddenAt : 0;
			hiddenAt = null;
			if (live.state === "closed") {
				live.start();
			} else if (
				live.state === "retrying" ||
				awayMs >= 15_000 ||
				live.isStale(STALE_RESUME_MS)
			) {
				live.reconnectNow();
			}
		}
	});
	if (typeof window !== "undefined")
		window.addEventListener("pageshow", (e) => {
			if (e.persisted || live.state !== "open" || live.isStale(STALE_RESUME_MS))
				live.reconnectNow();
		});
	onlineManager.subscribe((online) => {
		if (document.hidden) return;
		if (online && (live.state !== "open" || live.isStale(STALE_RESUME_MS)))
			live.reconnectNow();
	});
}

export { focusManager, onlineManager };
