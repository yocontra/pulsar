import { RpcError } from "../rpc.ts";
import type { Principal } from "../service/caller.ts";
import { splitAddress } from "../service/pool.ts";
import type { Federation } from "./index.ts";
import { type FedAction, OLD_NODE } from "./protocol.ts";
import { readSse } from "./sse.ts";

export function parseAddress(address: string): {
	machineId: string;
	localId: string;
} {
	const parts = splitAddress(address);
	if (!parts) throw new RpcError("not_found", `no agent ${address}`);
	return parts;
}

export function isOldNode(error: unknown): boolean {
	return error instanceof RpcError && OLD_NODE.has(error.code);
}

export async function actOrNull(
	fed: Pick<Federation, "act">,
	address: string,
	action: FedAction,
	as?: Principal,
	timeoutMs?: number,
): Promise<Record<string, unknown> | null> {
	try {
		return await fed.act(address, action, as, timeoutMs);
	} catch (error) {
		if (isOldNode(error)) return null;
		throw error;
	}
}

export function peerAct<T>(
	fed: Pick<Federation, "act">,
	machineId: string,
	action: FedAction,
	as?: Principal,
	timeoutMs?: number,
): Promise<Record<string, unknown> & T> {
	return fed.act(`${machineId}/`, action, as, timeoutMs) as Promise<
		Record<string, unknown> & T
	>;
}

export async function runPool<T>(
	items: readonly T[],
	concurrency: number,
	worker: (item: T) => Promise<void>,
): Promise<void> {
	if (!items.length) return;
	const iter = items.values();
	await Promise.all(
		Array.from({ length: Math.min(concurrency, items.length) }, async () => {
			for (const item of iter) await worker(item);
		}),
	);
}

interface WatchEntry<T> {
	fns: Set<(value: T) => void>;
	ac: AbortController;
	last: T | null;
}

export interface SseWatchSpec<T> {
	fed: Federation;
	path: string;
	query: Record<string, string>;
	retryMs: number;
	replayLast?: boolean;
	onOpen?: (
		missed: boolean,
		emit: (value: T) => void,
		entry: WatchEntry<T>,
	) => void;
	onEvent: (
		event: string,
		data: string,
		emit: (value: T) => void,
		entry: WatchEntry<T>,
	) => void;
	onHttpError?: (
		res: Response,
		emit: (value: T) => void,
	) => Promise<boolean | undefined> | boolean | undefined;
}

/** Shared ref-counted SSE watcher per key for remote peer streams. */
export class RemoteSseWatch<T> {
	private readonly watches = new Map<string, WatchEntry<T>>();

	watch(
		key: string,
		spec: () => SseWatchSpec<T>,
		fn: (value: T) => void,
	): () => void {
		let entry = this.watches.get(key);
		if (!entry) {
			entry = { fns: new Set(), ac: new AbortController(), last: null };
			this.watches.set(key, entry);
			this.follow(spec(), entry);
		} else if (spec().replayLast && entry.last !== null) {
			fn(entry.last);
		}
		entry.fns.add(fn);
		return () => {
			const cur = this.watches.get(key);
			if (!cur) return;
			cur.fns.delete(fn);
			if (cur.fns.size === 0) {
				cur.ac.abort();
				this.watches.delete(key);
			}
		};
	}

	private follow(spec: SseWatchSpec<T>, entry: WatchEntry<T>) {
		const { machineId, localId } = parseAddress(
			spec.query.agentAddress ?? `${spec.query.machineId}/${spec.query.agent}`,
		);
		const emit = (value: T) => {
			entry.last = value;
			for (const fn of [...entry.fns]) fn(value);
		};
		void (async () => {
			let missed = false;
			while (!entry.ac.signal.aborted) {
				const peer = spec.fed.state.peers.get(machineId);
				if (peer && peer.link === "tailnet") {
					try {
						const q = new URLSearchParams({
							...spec.query,
							agent: localId,
							login: spec.fed.ownerLogin ?? "",
							node: spec.fed.nodeName,
						});
						q.delete("agentAddress");
						q.delete("machineId");
						const res = await spec.fed.request(peer.node, `${spec.path}?${q}`, {
							signal: entry.ac.signal,
							stream: true,
							version: peer.version,
						});
						if (res.ok && res.body) {
							spec.onOpen?.(missed, emit, entry);
							await readSse(
								res.body,
								(event, data) => spec.onEvent(event, data, emit, entry),
								entry.ac.signal,
							);
						} else if (await spec.onHttpError?.(res, emit)) {
							return;
						} else {
							await res.body?.cancel();
						}
					} catch {}
				}
				if (entry.ac.signal.aborted) return;
				missed = true;
				await new Promise((r) => setTimeout(r, spec.retryMs).unref?.());
			}
		})();
	}

	close() {
		for (const w of this.watches.values()) w.ac.abort();
		this.watches.clear();
	}
}
