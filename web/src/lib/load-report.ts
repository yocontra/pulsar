export type LoadErrorKind =
	| "boot"
	| "chunk"
	| "ionic"
	| "module"
	| "sw-register"
	| "sw-install"
	| "sw-activate";

export interface LoadReport {
	kind: LoadErrorKind;
	build: string;
	urls: string[];
	error: { name: string; message: string };
	sw?: { controller: string | null; state: string; failed: string[] };
}

declare global {
	interface Window {
		__pulsarReport?: (
			kind: LoadErrorKind,
			err: unknown,
			urls?: string[],
		) => Promise<unknown>;
		__pulsarLastLoadError?: LoadReport;
		__pulsarLoadCode?: (r: LoadReport) => string;
		__pulsarLoadDetails?: () => string;
	}
}

export function reportLoad(
	kind: LoadErrorKind,
	err: unknown,
	urls?: string[],
): Promise<unknown> {
	try {
		return window.__pulsarReport?.(kind, err, urls) ?? Promise.resolve();
	} catch {
		return Promise.resolve();
	}
}

export function lastLoadReport(): { code: string; details: string } | null {
	try {
		const r = window.__pulsarLastLoadError;
		if (!r) return null;
		return {
			code: window.__pulsarLoadCode?.(r) ?? r.kind,
			details: window.__pulsarLoadDetails?.() ?? JSON.stringify(r),
		};
	} catch {
		return null;
	}
}
