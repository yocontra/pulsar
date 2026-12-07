import { readClaudeSession } from "../harnesses/claude-ident.ts";
import type { InterruptOutcome } from "../harnesses/types.ts";
import { processStart } from "../processes.ts";
import type { Store } from "../store.ts";
import type { Agent } from "../types.ts";

interface Turn {
	prompt: string;
	pid: number;
	birth: string;
	expires: number;
	state: "active" | "pending" | "stopped";
}

const UUID = /^[\da-f]{8}(?:-[\da-f]{4}){3}-[\da-f]{12}$/i;
const PREFIX = "claude-turn:";
const MAX_TURNS = 2000;

async function nativeBirth(pid: number, sessionId: string) {
	const [record, birth] = await Promise.all([
		readClaudeSession(pid),
		processStart(pid, "user"),
	]);
	return record?.pid === pid && record.sessionId === sessionId ? birth : null;
}

/** A hook starts a turn. The persisted prompt, session, PID and process birth
 * let its exact next tool boundary honor a Stop across a daemon restart. */
export class ClaudeTurnStops {
	private readonly turns = new Map<string, Turn>();
	private readonly verified = new WeakSet<Turn>();
	private readonly verifying = new WeakSet<Turn>();
	private readonly store: Store;
	private readonly closed: () => boolean;
	constructor(store: Store, closed: () => boolean) {
		this.store = store;
		this.closed = closed;
		for (const row of store.db
			.prepare("SELECT key, value FROM meta WHERE key GLOB 'claude-turn:*'")
			.all()) {
			try {
				const turn = JSON.parse(String(row.value)) as Turn;
				if (
					UUID.test(turn.prompt) &&
					Number.isSafeInteger(turn.pid) &&
					turn.pid > 0 &&
					typeof turn.birth === "string" &&
					turn.birth &&
					turn.expires > Date.now() &&
					["active", "pending", "stopped"].includes(turn.state) &&
					this.turns.size < MAX_TURNS
				) {
					this.turns.set(String(row.key).slice(PREFIX.length), turn);
					continue;
				}
			} catch {}
			store.metaDelete(String(row.key));
		}
	}

	private save(id: string, turn: Turn, state = turn.state) {
		this.store.metaSet(PREFIX + id, JSON.stringify({ ...turn, state }));
		turn.state = state;
		this.turns.set(id, turn);
	}
	forget(id: string) {
		if (this.turns.has(id)) {
			this.store.metaDelete(PREFIX + id);
			this.turns.delete(id);
		}
	}

	/** Verify a saved turn once when its parent returns to the new registry. */
	async recover(agent: Agent) {
		const turn = this.turns.get(agent.id);
		if (
			!turn ||
			!agent.sessionId ||
			turn.pid !== agent.pid ||
			this.verified.has(turn) ||
			this.verifying.has(turn)
		)
			return false;
		this.verifying.add(turn);
		try {
			const birth = await nativeBirth(turn.pid, agent.sessionId);
			if (this.closed() || this.turns.get(agent.id) !== turn || !birth)
				return false;
			if (turn.birth !== birth || turn.expires <= Date.now()) {
				this.forget(agent.id);
				return false;
			}
			this.verified.add(turn);
			return true;
		} finally {
			this.verifying.delete(turn);
		}
	}

	can(agent: Agent) {
		const turn = this.turns.get(agent.id);
		return (
			!!turn &&
			this.verified.has(turn) &&
			turn.state !== "stopped" &&
			turn.pid === agent.pid &&
			turn.expires > Date.now() &&
			agent.harness === "claude" &&
			!agent.meta.subagentOf &&
			agent.meta.acp !== "1" &&
			agent.status !== "idle" &&
			agent.status !== "gone"
		);
	}

	async request(agent: Agent): Promise<InterruptOutcome> {
		const turn = this.turns.get(agent.id);
		if (
			!turn ||
			!this.can(agent) ||
			!agent.sessionId ||
			(await nativeBirth(turn.pid, agent.sessionId)) !== turn.birth ||
			this.closed() ||
			this.turns.get(agent.id) !== turn ||
			!this.can(agent)
		)
			return { result: "not-running", via: "claude-hook" };
		this.save(agent.id, turn, "pending");
		return {
			result: "pending",
			via: "claude-hook",
			detail: "Stop requested at the next Claude tool boundary.",
		};
	}

	async observe(agent: Agent | undefined, input: Record<string, unknown>) {
		const { sessionId, pid, prompt, event } = input;
		if (
			agent?.harness !== "claude" ||
			agent.meta.acp === "1" ||
			agent.meta.subagentOf ||
			agent.status === "gone" ||
			typeof sessionId !== "string" ||
			agent.sessionId !== sessionId ||
			typeof pid !== "number" ||
			pid !== agent.pid ||
			typeof prompt !== "string" ||
			!UUID.test(prompt)
		)
			return false;
		const turn = this.turns.get(agent.id);
		const starting = event === "UserPromptSubmit";
		const ending = event === "Stop" || event === "StopFailure";
		const boundary = event === "PreToolUse" || event === "PostToolUse";
		if (
			!starting &&
			(turn?.pid !== pid ||
				turn.prompt !== prompt ||
				!(ending || (boundary && turn.state !== "active")))
		)
			return false;
		const birth = await nativeBirth(pid, sessionId);
		if (!birth || this.closed() || this.turns.get(agent.id) !== turn)
			return false;
		if (starting) {
			if (turn?.prompt === prompt && turn.pid === pid && turn.birth === birth) {
				this.verified.add(turn);
				return false;
			}
			if (this.turns.size >= MAX_TURNS && !turn) {
				const oldest = [...this.turns].find(
					([, saved]) =>
						saved.expires <= Date.now() || saved.state === "active",
				);
				if (!oldest) return false;
				this.forget(oldest[0]);
			}
			const current: Turn = {
				pid,
				birth,
				prompt,
				state: "active",
				expires: Date.now() + 24 * 60 * 60_000,
			};
			this.save(agent.id, current);
			this.verified.add(current);
		} else if (turn && turn.birth === birth && turn.expires > Date.now()) {
			if (ending) this.forget(agent.id);
			else {
				if (turn.state !== "stopped") this.save(agent.id, turn, "stopped");
				return true;
			}
		}
		return false;
	}
}
