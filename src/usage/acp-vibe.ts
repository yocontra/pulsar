import { count, obj } from "./shared.ts";

type Counters = {
	input: number;
	output: number;
	cached: number;
	total: number;
};

function counters(
	input: unknown,
	output: unknown,
	cached: unknown,
	total: unknown,
): Counters | null {
	const i = count(input),
		o = count(output),
		c = count(cached),
		t = count(total);
	return i === null ||
		o === null ||
		c === null ||
		t === null ||
		c > i ||
		i + o !== t
		? null
		: { input: i, output: o, cached: c, total: t };
}

/** Each native stats snapshot reports the latest response delta, rather than
 * the whole prompt total. Reconcile each scoped event before summing a turn. */
function reconcileSteeredStats(
	value: unknown,
	before: Counters,
	after: Counters,
) {
	if (!Array.isArray(value) || !value.length || value.length > 256)
		return false;
	let previous = before;
	for (const sample of value) {
		if (!Array.isArray(sample) || sample.length !== 6) return false;
		const [i, o, c, di, dout, dc] = sample.map(count);
		if (
			i == null ||
			o == null ||
			c == null ||
			di == null ||
			dout == null ||
			dc == null ||
			c > i ||
			i < previous.input ||
			o < previous.output ||
			c < previous.cached
		)
			return false;
		if (i === previous.input && o === previous.output && c === previous.cached)
			continue;
		if (
			i - previous.input !== di ||
			o - previous.output !== dout ||
			c - previous.cached !== dc
		)
			return false;
		previous = { input: i, output: o, cached: c, total: i + o };
	}
	return (
		after.input === previous.input &&
		after.output === previous.output &&
		after.cached === previous.cached
	);
}

interface Flight {
	before: Counters | null;
	update: { counts: Counters; lastTurn: number } | null;
	userId?: string;
	ambiguous?: true;
	steering: Map<string, boolean>;
}

/** The verified Vibe 3.1.5 snapshots report cumulative input inclusive of
 * cache reads. The prompt response carries the same counters. Only count a
 * witnessed, isolated difference across one native turn. */
export class VibeAcpUsage {
	private baseline: Counters | null = null;
	private flight?: Flight;

	observe(meta: unknown) {
		const row = obj(meta);
		const next =
			row &&
			counters(
				row.promptTokens,
				row.completionTokens,
				row.cachedTokens,
				row.totalTokens,
			);
		const lastTurn = count(row?.lastTurnTotalTokens);
		if (this.flight) {
			this.flight.update =
				next && lastTurn !== null ? { counts: next, lastTurn } : null;
			return;
		}
		this.baseline = next;
	}

	begin() {
		this.flight = { before: this.baseline, update: null, steering: new Map() };
		this.baseline = null;
	}

	userMessage(id: unknown) {
		const flight = this.flight;
		if (!flight) {
			this.baseline = null;
			return;
		}
		if (typeof id !== "string" || !id || id.length > 200) {
			flight.ambiguous = true;
		} else if (flight.steering.has(id)) {
			flight.steering.set(id, true);
		} else if (flight.userId && flight.userId !== id) {
			flight.ambiguous = true;
		} else {
			flight.userId = id;
		}
	}

	/** Native Vibe echoes the exact client input ID for accepted steering. */
	expectSteer(id: string) {
		const flight = this.flight;
		flight?.steering.set(id, false);
		return () => {
			if (flight?.steering.get(id) === true) flight.ambiguous = true;
			flight?.steering.delete(id);
		};
	}

	invalidate() {
		this.baseline = null;
		if (this.flight) this.flight.ambiguous = true;
	}

	finish(value: unknown, stopReason?: string, nativeStats?: unknown) {
		const flight = this.flight;
		this.flight = undefined;
		const row = obj(value);
		if ((row?.cachedWriteTokens ?? 0) !== 0 || (row?.thoughtTokens ?? 0) !== 0)
			return null;
		const after =
			row &&
			counters(
				row.inputTokens,
				row.outputTokens,
				row.cachedReadTokens ?? 0,
				row.totalTokens,
			);
		if (!flight || !after) return null;
		// A valid response is a baseline for a later prompt, even when the first
		// one followed an unavailable baseline or the provider reset its counters.
		if (!flight.ambiguous) this.baseline = after;
		if (flight.ambiguous || [...flight.steering.values()].includes(false))
			return null;
		const { before, update, userId } = flight;
		if (!before || !update || !userId || stopReason !== "end_turn") return null;
		if (
			after.total !== update.counts.total ||
			after.input !== update.counts.input ||
			after.output !== update.counts.output ||
			after.cached !== update.counts.cached
		)
			return null;
		const total = after.total - before.total;
		const cached = after.cached - before.cached;
		const uncached = after.input - before.input - cached;
		const output = after.output - before.output;
		if (
			total <= 0 ||
			cached < 0 ||
			uncached < 0 ||
			output < 0 ||
			(flight.steering.size || nativeStats !== undefined
				? !reconcileSteeredStats(nativeStats, before, after)
				: total !== update.lastTurn)
		)
			return null;
		return {
			inputTokens: uncached,
			outputTokens: output,
			cachedReadTokens: cached,
			totalTokens: total,
		};
	}
}
