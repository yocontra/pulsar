import { useSyncExternalStore } from "react";

let now = Date.now();
const ticks = new Set<() => void>();
let clock: ReturnType<typeof setInterval> | undefined;

function tickSubscribe(fn: () => void) {
	ticks.add(fn);
	if (!clock) {
		now = Date.now();
		clock = setInterval(() => {
			if (typeof document !== "undefined" && document.hidden) return;
			now = Date.now();
			for (const t of [...ticks]) t();
		}, 1000);
	}
	return () => {
		ticks.delete(fn);
		if (!ticks.size) {
			clearInterval(clock);
			clock = undefined;
		}
	};
}

export function useNow(): number {
	return useSyncExternalStore(
		tickSubscribe,
		() => now,
		() => now,
	);
}
