export interface ChannelLike {
	postMessage(message: unknown): void;
	onmessage: ((e: { data: unknown }) => void) | null;
	close(): void;
}

type Msg =
	| { t: "ask" }
	| { t: "token"; token: string }
	| { t: "drop"; token: string };

export interface TokenShare {
	ready: Promise<void>;
	announce(next: string | null, prev: string | null): void;
	close(): void;
}

export const CHANNEL = "pulsar.session";

function isMsg(d: unknown): d is Msg {
	const m = d as Msg | null;
	if (!m || typeof m !== "object") return false;
	if (m.t === "ask") return true;
	return (
		(m.t === "token" || m.t === "drop") &&
		typeof m.token === "string" &&
		m.token.length > 0 &&
		m.token.length <= 200
	);
}

export function shareToken(opts: {
	get(): string | null;
	adopt(token: string | null): void;
	channel?: ChannelLike | null;
	waitMs?: number;
}): TokenShare {
	const ch =
		opts.channel === undefined
			? typeof BroadcastChannel === "function"
				? (new BroadcastChannel(CHANNEL) as unknown as ChannelLike)
				: null
			: opts.channel;
	let settle = () => {};
	const ready = ch
		? new Promise<void>((resolve) => {
				const t = setTimeout(resolve, opts.waitMs ?? 150);
				settle = () => {
					clearTimeout(t);
					resolve();
				};
			})
		: Promise.resolve();
	if (ch) {
		ch.onmessage = (e) => {
			const m = e.data;
			if (!isMsg(m)) return;
			const mine = opts.get();
			if (m.t === "ask") {
				if (mine) ch.postMessage({ t: "token", token: mine } satisfies Msg);
			} else if (m.t === "token") {
				if (m.token !== mine) opts.adopt(m.token);
				settle();
			} else if (m.token === mine) opts.adopt(null);
		};
		ch.postMessage({ t: "ask" } satisfies Msg);
	}
	return {
		ready,
		announce(next, prev) {
			if (!ch) return;
			if (next) ch.postMessage({ t: "token", token: next } satisfies Msg);
			else if (prev) ch.postMessage({ t: "drop", token: prev } satisfies Msg);
		},
		close() {
			settle();
			ch?.close();
		},
	};
}
