declare global {
	interface Window {
		__pulsarPrefetching?: number;
	}
}

export function prefetch(loads: Array<() => Promise<unknown>>): void {
	window.__pulsarPrefetching = (window.__pulsarPrefetching ?? 0) + 1;
	void Promise.allSettled(loads.map((load) => load())).then(() => {
		window.__pulsarPrefetching = Math.max(
			0,
			(window.__pulsarPrefetching ?? 1) - 1,
		);
	});
}
