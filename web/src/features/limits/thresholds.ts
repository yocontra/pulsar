export const MIN_PERCENT = 1;
export const MAX_PERCENT = 99;
export const MAX_THRESHOLDS = 3;

export const THRESHOLD_HELP = `Up to ${MAX_THRESHOLDS} values from ${MIN_PERCENT} to ${MAX_PERCENT}.`;
export const OFF_HELP = "Turn on usage limit warnings to change this.";

export type ThresholdChange =
	| { ok: true; thresholds: number[] }
	| { ok: false; why: string };

/** What the Add field keeps while the user types: digits only. */
export const digitsOnly = (text: string) => text.replace(/\D/g, "").slice(0, 3);

const sorted = (values: number[]) => [...values].sort((a, b) => a - b);

/** Adds the typed value, or says in one sentence why it cannot be added. */
export function addThreshold(current: number[], text: string): ThresholdChange {
	const t = text.trim().replace(/%$/, "");
	if (!/^\d+$/.test(t))
		return {
			ok: false,
			why: `Type a whole number from ${MIN_PERCENT} to ${MAX_PERCENT}.`,
		};
	const n = Number(t);
	if (n < MIN_PERCENT || n > MAX_PERCENT)
		return {
			ok: false,
			why: `${n}% is not allowed. Use a number from ${MIN_PERCENT} to ${MAX_PERCENT}.`,
		};
	if (current.includes(n))
		return { ok: false, why: `${n}% is already in the list.` };
	if (current.length >= MAX_THRESHOLDS)
		return {
			ok: false,
			why: `You can have ${MAX_THRESHOLDS} values at most. Remove one first.`,
		};
	return { ok: true, thresholds: sorted([...current, n]) };
}

/** Removes a value, or says why it must stay. */
export function removeThreshold(current: number[], n: number): ThresholdChange {
	const next = current.filter((v) => v !== n);
	if (next.length === 0)
		return { ok: false, why: "Keep one value at least. Add another first." };
	return { ok: true, thresholds: sorted(next) };
}
