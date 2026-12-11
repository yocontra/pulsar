import { readFile } from "node:fs/promises";
import {
	acpTranscriptPath,
	acpUsagePath,
} from "../harnesses/acp-transcript.ts";
import type { UsageCostSource } from "../http/wire.ts";
import { parseJsonSafe, writeFileAtomic } from "../util.ts";
import { count, fin } from "./shared.ts";

interface Session {
	harness: string;
	sessionId: string;
}

export interface AcpUsage {
	context: { used: number; window: number } | null;
	cost: {
		amount: number;
		source: Extract<UsageCostSource, "estimated" | "reported">;
	} | null;
}

type AcpUsageUpdate = {
	used: number;
	size: number;
	cost?: { amount: number; currency: string } | null;
};

function pathOf({ harness, sessionId }: Session) {
	return acpUsagePath(acpTranscriptPath(harness, sessionId));
}

function costOf(value: unknown): AcpUsage["cost"] {
	const cost = value as Partial<NonNullable<AcpUsage["cost"]>> | null;
	const amount = fin(cost?.amount);
	if (
		amount === null ||
		amount < 0 ||
		(cost?.source !== "reported" && cost?.source !== "estimated")
	)
		return null;
	return { amount, source: cost.source };
}

function contextOf(used: unknown, window: unknown): AcpUsage["context"] {
	const u = count(used);
	const w = count(window);
	return u !== null && w !== null && w > 0 ? { used: u, window: w } : null;
}

export async function loadAcpUsage(session: Session): Promise<AcpUsage | null> {
	const text = await readFile(pathOf(session), "utf8").catch(() => null);
	const value = text ? parseJsonSafe<Partial<AcpUsage>>(text) : null;
	if (!value) return null;
	const cost = costOf(value.cost);
	return {
		context: contextOf(value.context?.used, value.context?.window),
		cost:
			cost && session.harness === "goose"
				? { ...cost, source: "estimated" }
				: cost,
	};
}

/**
 * ACP reports current context and an optional cumulative session amount.
 * Store the snapshot separately from native token history. Context is not
 * billable token usage and a cumulative amount has no per-hour attribution.
 */
export async function saveAcpUsage(
	session: Session,
	update: AcpUsageUpdate,
): Promise<AcpUsage | null> {
	const context = contextOf(update.used, update.size);
	if (!context && update.cost === undefined) return null;
	const previous =
		!context || update.cost === undefined ? await loadAcpUsage(session) : null;
	const cost =
		update.cost === undefined
			? (previous?.cost ?? null)
			: update.cost?.currency === "USD"
				? costOf({
						amount: update.cost.amount,
						source: session.harness === "goose" ? "estimated" : "reported",
					})
				: null;
	const snapshot = { context: context ?? previous?.context ?? null, cost };
	await writeFileAtomic(pathOf(session), JSON.stringify(snapshot), {
		mode: 0o600,
	});
	return snapshot;
}

/** Serialize writes, retaining the latest context and explicit cost patch. */
export class AcpUsageWriter {
	private readonly session: Session;
	private readonly observed: () => void;
	private pending?: AcpUsageUpdate;
	private drain?: Promise<void>;

	constructor(session: Session, observed: () => void) {
		this.session = session;
		this.observed = observed;
	}

	add(update: AcpUsageUpdate) {
		const previous = this.pending;
		const validContext = contextOf(update.used, update.size);
		if (!validContext && update.cost === undefined) return;
		this.pending = {
			used: validContext ? update.used : (previous?.used ?? update.used),
			size: validContext ? update.size : (previous?.size ?? update.size),
			cost: update.cost === undefined ? previous?.cost : update.cost,
		};
		this.drain ??= this.flush();
	}

	finish(): Promise<void> | undefined {
		return this.drain;
	}

	private async flush() {
		while (this.pending) {
			const update = this.pending;
			this.pending = undefined;
			try {
				const saved = await saveAcpUsage(this.session, update);
				if (saved?.context || saved?.cost) this.observed();
			} catch (error) {
				console.error("ACP usage snapshot write failed", error);
			}
		}
		this.drain = undefined;
	}
}
