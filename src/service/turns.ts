import { open } from "node:fs/promises";
import { driverFor } from "../harnesses/index.ts";
import type { TurnKind } from "../http/wire.ts";
import type { ResolvedTranscript } from "../transcripts/tailer.ts";
import { turnError } from "../transcripts/turn-outcome.ts";
import { newParseState } from "../transcripts/types.ts";
import type { Agent } from "../types.ts";
import { catchUpConversation } from "./catch-up.ts";
import type { EventBus } from "./events.ts";
import type { Interest } from "./interest.ts";
import {
	clean,
	clip,
	SUMMARY_MAX,
	type TurnSummary,
	turnNotice,
	whoOf,
} from "./push-copy.ts";
import type { Registry } from "./registry.ts";
import { summarizeTurn } from "./turn-summary.ts";

/**
 * Finish and fail notifications, from `agent:status`.
 *
 * A local agent's turn ended when it went busy → idle (the registry has
 * already held the idle for its settle time) and stayed idle for a further
 * grace period. It "failed" when the harness ended the turn with an error
 * (src/transcripts/turn-outcome.ts), else it "finished". A new agent's first
 * status, busy → unknown (status lost, not a finished turn) and busy → gone
 * are not turns.
 *
 * Every node decides this for its own agents and shares the last turn in its
 * agent feed (`FedAgent.turn`); other nodes announce a remote agent's new
 * turn as the same `agent:turn` event, with its pool address. Each node then
 * notifies (`notify`: the app's SSE stream and Web Push) only for agents the
 * operator recently acted on through it (`Interest`), since only that node
 * saw it. So a finish on one machine reaches a phone subscribed on another.
 */

export type { TurnKind };

/** One agent's last ended turn, as its home node decided it. */
export interface TurnRecord {
	kind: TurnKind;
	/** When the agent went idle (home node's clock, ms). */
	at: number;
	/** The transcript address for a native process that can switch conversations. */
	conversation?: string;
	/** What the turn did (its notification's text); absent when the log can't say. */
	summary?: TurnSummary;
}

/** Idle this long after the settle time before a turn counts as ended. */
export const GRACE_MS = 5000;
/** How much of the log's end is read to find how the turn ended. */
const TAIL_BYTES = 256 * 1024;
/** Notified turns remembered for de-duplication. */
const SEEN_MAX = 500;

export interface TurnsOptions {
	events: EventBus;
	registry: Registry;
	interest: Interest;
	lookup?: (id: string) => Agent | undefined;
	resolve: (
		agent: Agent,
	) => ResolvedTranscript | null | Promise<ResolvedTranscript | null>;
	onTurn?: (turn: TurnRecord & { agentId: string }) => void;
	onBusy?: (agentId: string) => void;
	graceMs?: number;
}

export class Turns {
	private readonly o: TurnsOptions;
	private readonly graceMs: number;
	private pending = new Map<string, ReturnType<typeof setTimeout>>();
	private last = new Map<string, TurnRecord>();
	private seen = new Set<string>();
	private off: (() => void) | null = null;

	constructor(opts: TurnsOptions) {
		this.o = opts;
		this.graceMs = opts.graceMs ?? GRACE_MS;
	}

	start() {
		if (this.off) return;
		const offStatus = this.o.events.on("agent:status", (s) => {
			if (s.to === "busy" || s.to === "gone") {
				if (s.to === "busy") this.o.onBusy?.(s.agentId);
				this.cancel(s.agentId);
				if (s.to === "gone") this.last.delete(s.agentId);
				return;
			}
			if (s.from !== "busy" || s.to !== "idle") return;
			this.schedule(s.agentId, s.at);
		});
		const offTurn = this.o.events.on("agent:turn", (t) => {
			this.o.onTurn?.(t);
			const key = `${t.agentId}@${t.at}`;
			if (this.seen.has(key) || !this.o.interest.has(t.agentId)) return;
			this.seen.add(key);
			if (this.seen.size > SEEN_MAX) {
				const first = this.seen.values().next().value;
				if (first !== undefined) this.seen.delete(first);
			}
			// The same title and body as the push (src/service/push-copy.ts).
			const { title, body } = turnNotice(
				t.kind,
				t.agentId,
				whoOf(this.o.registry, t.agentId),
				"",
				t.summary,
				t.at,
			);
			this.o.events.emit("notify", {
				kind: t.kind,
				agentId: t.agentId,
				at: t.at,
				...(t.summary ? { summary: t.summary } : {}),
				title,
				body,
			});
		});
		this.off = () => {
			offStatus();
			offTurn();
		};
	}

	stop() {
		this.off?.();
		this.off = null;
		for (const t of this.pending.values()) clearTimeout(t);
		this.pending.clear();
	}

	/** A local agent's last ended turn (its feed record). */
	lastTurn(agentId: string): TurnRecord | undefined {
		return this.last.get(agentId);
	}

	private cancel(agentId: string) {
		const t = this.pending.get(agentId);
		if (t === undefined) return;
		clearTimeout(t);
		this.pending.delete(agentId);
	}

	/** A provider child can settle without registering a push address. */
	childEnded(agent: Agent, at = Date.now()) {
		if (this.off) this.schedule(agent.id, at, agent.status === "gone");
	}

	private schedule(agentId: string, at: number, completedChild = false) {
		this.cancel(agentId);
		const current = () => this.pending.get(agentId) === timer;
		const timer = setTimeout(() => {
			void this.settle(agentId, at, completedChild, current).finally(() => {
				if (current()) this.pending.delete(agentId);
			});
		}, this.graceMs);
		timer.unref?.();
		this.pending.set(agentId, timer);
	}

	private agent(agentId: string): Agent | undefined {
		return this.o.lookup?.(agentId) ?? this.o.registry.get(agentId);
	}

	private async settle(
		agentId: string,
		at: number,
		completedChild: boolean,
		current: () => boolean,
	) {
		const settled = (agent: Agent) =>
			agent.status === "idle" || (completedChild && agent.status === "gone");
		const agent = this.agent(agentId);
		if (!agent || !settled(agent)) return;
		const conversation = catchUpConversation(agent);
		const { failed, summary } = await this.outcome(agent);
		const kind: TurnKind = failed ? "failed" : "finished";
		// Status, ownership and the scheduled turn can change while the source is read.
		const now = this.agent(agentId);
		if (
			!this.off ||
			!current() ||
			!now ||
			!settled(now) ||
			catchUpConversation(now) !== conversation
		)
			return;
		const previous = this.last.get(agentId);
		if (
			previous &&
			(previous.conversation ?? agentId) === conversation &&
			((summary?.turnId && summary.turnId === previous.summary?.turnId) ||
				(summary?.event && summary.event === previous.summary?.event))
		)
			return;
		const record: TurnRecord = {
			kind,
			at,
			...(conversation !== agentId && { conversation }),
			...(summary && { summary }),
		};
		this.last.set(agentId, record);
		this.o.events.emit("agent:turn", { agentId, ...record });
	}

	/**
	 * How the turn ended, from the end of the agent's log: whether the
	 * harness ended it with an error, and what it did (src/service/turn-summary.ts).
	 */
	private async outcome(
		agent: Agent,
	): Promise<{ failed: boolean; summary?: TurnSummary }> {
		let tail: string;
		let t: ResolvedTranscript | null;
		try {
			t = await this.o.resolve(agent);
			if (!t) return { failed: false };
			if (t.source.kind === "poll") {
				const page = await t.source.fetch(null);
				const summary = summarizeTurn(page.events);
				return Object.keys(summary).length
					? { failed: Boolean(summary.error), summary }
					: { failed: false };
			}
			if (t.source.guess) return { failed: false };
			tail = await tailOf(t.source.path);
		} catch {
			return { failed: false };
		}
		let failed = false;
		try {
			const read =
				t.turnFailed ?? driverFor(agent.harness)?.transcript?.turnFailed;
			failed = read ? read(tail) : false;
		} catch {}
		try {
			const events = t.parse(
				tail,
				newParseState({ cwd: t.cwd ?? agent.cwd ?? null }),
			);
			const summary = summarizeTurn(events, failed);
			// The log's own error record says it best (the parsers skip it).
			const error = failed ? turnError(tail) : null;
			if (error) summary.error = clip(clean(error), SUMMARY_MAX);
			return Object.keys(summary).length ? { failed, summary } : { failed };
		} catch {
			return { failed };
		}
	}
}

/** The last `TAIL_BYTES` of a file, from its first whole line. */
async function tailOf(path: string): Promise<string> {
	const fh = await open(path, "r");
	try {
		const { size } = await fh.stat();
		const start = Math.max(0, size - TAIL_BYTES);
		const buf = Buffer.alloc(size - start);
		await fh.read(buf, 0, buf.length, start);
		const text = buf.toString("utf8");
		return start > 0 ? text.slice(text.indexOf("\n") + 1) : text;
	} finally {
		await fh.close();
	}
}
