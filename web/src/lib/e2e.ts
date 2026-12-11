export function e2eNumber(name: string): number | null {
	const e2e = (globalThis as { __pulsarE2E?: Record<string, unknown> })
		.__pulsarE2E;
	const v = e2e?.[name];
	return typeof v === "number" && v >= 0 ? v : null;
}
