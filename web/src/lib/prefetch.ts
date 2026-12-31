declare global {
	interface Window {
		__pulsarPrefetching?: number;
	}
}

/** The other files of a failed import report their errors later than it does. */
const LATE_ERRORS_MS = 10_000;

/**
 * Load chunks in the background. A failure must not reload the app
 * (public/boot.js); a page that you open and that cannot load still does.
 */
export function prefetch(loads: Array<() => Promise<unknown>>): void {
	window.__pulsarPrefetching = (window.__pulsarPrefetching ?? 0) + 1;
	const done = () => {
		window.__pulsarPrefetching = Math.max(
			0,
			(window.__pulsarPrefetching ?? 1) - 1,
		);
	};
	void Promise.allSettled(loads.map((load) => load())).then((results) => {
		if (results.some((r) => r.status === "rejected"))
			setTimeout(done, LATE_ERRORS_MS);
		else done();
	});
}
