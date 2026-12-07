import { createRequire } from "node:module";
import { join } from "node:path";
import {
	ANTIGRAVITY_SESSION_ID,
	antigravityConversations,
} from "../harnesses/antigravity-ident.ts";
import { message } from "../harnesses/antigravity-proto.ts";
import type { InterruptOutcome } from "../harnesses/types.ts";
import { processStart } from "../processes.ts";
import type { Store } from "../store.ts";
import type { Agent } from "../types.ts";

type Turn = { index: number; timestamp: string };

/** The indexed user-step number and the provider timestamp distinguish turns even after a rewind. */
export function nativeUserTurn(
	session: string,
	directory = antigravityConversations(),
): Turn | null {
	if (!ANTIGRAVITY_SESSION_ID.test(session)) return null;
	const { DatabaseSync } = createRequire(import.meta.url)(
		"node:sqlite",
	) as typeof import("node:sqlite");
	let db: InstanceType<typeof DatabaseSync> | undefined;
	try {
		db = new DatabaseSync(join(directory, `${session}.db`), { readOnly: true });
		const row = db
			.prepare(
				"SELECT idx, substr(metadata, 1, 128) AS header FROM steps WHERE step_type = 14 ORDER BY idx DESC LIMIT 1",
			)
			.get();
		if (
			!row ||
			typeof row.idx !== "number" ||
			row.idx < 0 ||
			!(row.header instanceof Uint8Array)
		)
			return null;
		// Field 1 of step metadata is its timestamp, before any variable-length metadata.
		const raw = row.header;
		if (raw[0] !== 10 || !raw[1] || raw[1] > 24 || raw[1] + 2 > raw.length)
			return null;
		const stamp = raw.subarray(2, 2 + raw[1]);
		const seconds = message(stamp).get(1);
		if (typeof seconds !== "number" || seconds <= 0) return null;
		return { index: row.idx, timestamp: Buffer.from(stamp).toString("hex") };
	} catch {
		return null;
	} finally {
		db?.close();
	}
}

interface Pending {
	pid: number;
	birth: string;
	rootSession: string;
	session: string;
	key: Turn;
	expires: number;
}
const STORE_KEY = "antigravity:native-stop-requests";
const MAX_PENDING = 128;
const TIMEOUT = 30 * 60 * 1000;

function pendingId(p: Pending): string {
	const root = `antigravity:${p.rootSession}`;
	return p.session === p.rootSession ? root : `${root}/sub:${p.session}`;
}

function validPending(row: unknown, now: number): row is Pending {
	if (!row || typeof row !== "object") return false;
	const p = row as Partial<Pending>;
	return (
		typeof p.pid === "number" &&
		Number.isSafeInteger(p.pid) &&
		p.pid > 1 &&
		typeof p.birth === "string" &&
		p.birth.length > 0 &&
		p.birth.length <= 128 &&
		typeof p.rootSession === "string" &&
		ANTIGRAVITY_SESSION_ID.test(p.rootSession) &&
		typeof p.session === "string" &&
		ANTIGRAVITY_SESSION_ID.test(p.session) &&
		typeof p.key?.index === "number" &&
		Number.isSafeInteger(p.key.index) &&
		p.key.index >= 0 &&
		typeof p.key.timestamp === "string" &&
		/^(?:[0-9a-f]{2}){1,24}$/.test(p.key.timestamp) &&
		typeof p.expires === "number" &&
		Number.isSafeInteger(p.expires) &&
		now < p.expires &&
		p.expires <= now + TIMEOUT
	);
}

export class NativeHookStops {
	private loaded = false;
	private readonly pending = new Map<string, Pending>();
	private readonly store: Pick<Store, "metaGet" | "metaSet" | "metaDelete">;

	constructor(store: Pick<Store, "metaGet" | "metaSet" | "metaDelete">) {
		this.store = store;
	}

	private restore() {
		if (this.loaded) return;
		// The daemon constructor runs before it acquires the serving lock.
		this.loaded = true;
		try {
			const entries: unknown = JSON.parse(
				this.store.metaGet(STORE_KEY) ?? "[]",
			);
			if (!Array.isArray(entries)) return;
			const now = Date.now();
			for (const row of entries.slice(0, MAX_PENDING)) {
				if (validPending(row, now)) this.pending.set(pendingId(row), row);
			}
		} catch {
			// Unreadable local state cannot identify a pending turn.
		}
	}

	private write(id: string, value?: Pending) {
		// Persist before changing this process's view or acknowledging a Stop.
		const now = Date.now();
		const next = [...this.pending.entries()]
			.filter(([key, p]) => key !== id && p.expires > now)
			.map(([, p]) => p);
		if (value) next.push(value);
		if (next.length) this.store.metaSet(STORE_KEY, JSON.stringify(next));
		else this.store.metaDelete(STORE_KEY);
		this.pending.clear();
		for (const row of next) this.pending.set(pendingId(row), row);
	}

	has(id: string) {
		this.restore();
		return (this.pending.get(id)?.expires ?? 0) > Date.now();
	}

	async request(agent: Agent, root: Agent): Promise<InterruptOutcome> {
		const via = "native-hook";
		const pid = root.pid;
		const rootSession = root.sessionId;
		const session = agent.sessionId;
		const key = session && nativeUserTurn(session);
		const birth = pid && (await processStart(pid, "user"));
		if (
			!pid ||
			!birth ||
			!key ||
			!session ||
			!rootSession ||
			!ANTIGRAVITY_SESSION_ID.test(rootSession) ||
			(root.meta.processStart && root.meta.processStart !== birth)
		)
			return {
				result: "unsupported",
				via,
				detail: "Antigravity could not verify the current turn.",
			};
		// Check again after reading process identity: never bind a pending click to another turn.
		const current = nativeUserTurn(session);
		if (
			!current ||
			current.index !== key.index ||
			current.timestamp !== key.timestamp
		)
			return {
				result: "not-running",
				via,
				detail: "The selected turn already ended.",
			};
		const pending = {
			pid,
			birth,
			session,
			rootSession,
			key,
			expires: Date.now() + TIMEOUT,
		};
		if (pendingId(pending) !== agent.id)
			return {
				result: "unsupported",
				via,
				detail: "Antigravity could not verify the selected conversation.",
			};
		if (
			!this.has(agent.id) &&
			[...this.pending.keys()].filter((id) => this.has(id)).length >=
				MAX_PENDING
		)
			return {
				result: "unsupported",
				via,
				detail: "Too many Antigravity Stop requests are pending.",
			};
		this.write(agent.id, pending);
		return {
			result: "pending",
			via,
			detail: "Stop requested at the next Antigravity invocation boundary.",
		};
	}

	private verifiedTurn(
		agent: Agent,
		pid: number,
		birth: string | null,
		clearOnEnd = false,
	): Turn | null {
		if (!this.has(agent.id) || !birth) return null;
		const p = this.pending.get(agent.id)!;
		if (p.pid !== pid || birth !== p.birth || agent.sessionId !== p.session) {
			this.write(agent.id);
			return null;
		}
		if (clearOnEnd) {
			this.write(agent.id);
			return null;
		}
		const now = nativeUserTurn(p.session);
		if (!now) return null;
		if (now.index !== p.key.index || now.timestamp !== p.key.timestamp) {
			this.write(agent.id);
			return null;
		}
		return now;
	}

	shouldDenyTool(agent: Agent, pid: number, birth: string | null): boolean {
		return this.verifiedTurn(agent, pid, birth) !== null;
	}

	consume(
		agent: Agent,
		pid: number,
		birth: string | null,
		phase: unknown,
		initial: unknown,
		invocation: unknown,
	): boolean {
		const now = this.verifiedTurn(agent, pid, birth, phase === "end");
		if (!now) return false;
		if (
			(phase !== "post" && phase !== "pre") ||
			typeof initial !== "number" ||
			!Number.isSafeInteger(initial) ||
			initial <= now.index ||
			typeof invocation !== "number" ||
			!Number.isSafeInteger(invocation) ||
			invocation < 0
		)
			return false;
		this.write(agent.id);
		return true;
	}
}
