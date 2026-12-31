import {
	ApiError,
	api,
	hasSessionToken,
	normalizeSend,
	request,
	sessionReady,
} from "../api/client.ts";
import { skippedForSends } from "../api/prove-state.ts";
import type {
	AgentRow,
	Hello,
	SendRequest,
	SendResponse,
	SendResult,
} from "../api/types.ts";
import { signal } from "../base/signals.ts";
import { noteSent } from "../lib/sent.ts";
import { failure, hello } from "../lib/store.ts";
import { keys } from "./keys.ts";
import { queryClient } from "./runtime.ts";

const PREFIX = "pulsar.outbox.v1.";
const MAX_AGE = 7 * 86400000;
const queued: SendResult = {
	localQueued: true,
	total: 0,
	machines: 0,
	breakdown: [],
	counts: {},
};
type Entry = {
	owner: string;
	target: string;
	label: string;
	req: SendRequest;
	at: number;
	createdAt?: number;
	verified: boolean;
	error?: string;
};
export const pending = signal<Entry[]>([]);
const sending = new Set<string>();
const key = (e: Entry) => PREFIX + e.req.clientId;
export const ownerOf = (h?: Hello | null) =>
	h?.you?.login
		? JSON.stringify([h.machineId, h.you.login, !!h.sharedAccess])
		: null;
export function transient(e: unknown) {
	return (
		(e instanceof ApiError &&
			(e.kind === "offline" ||
				e.kind === "daemon-down" ||
				e.status === 408 ||
				e.code === "identity_unavailable")) ||
		(e instanceof Error &&
			(e.name === "TimeoutError" || e.name === "AbortError"))
	);
}
function read() {
	const items: Entry[] = [];
	try {
		for (let i = 0; i < localStorage.length; i++) {
			const k = localStorage.key(i);
			if (!k?.startsWith(PREFIX)) continue;
			try {
				const item = JSON.parse(localStorage.getItem(k)!) as Entry;
				if (
					item?.req?.ids?.length === 1 &&
					item.target === item.req.ids[0] &&
					!item.req.to &&
					!item.req.dryRun &&
					!item.req.resolveToken &&
					key(item) === k &&
					Number.isFinite(item.at)
				)
					items.push(item);
			} catch {}
		}
	} catch {}
	return items.sort((a, b) => a.at - b.at || key(a).localeCompare(key(b)));
}
function refresh() {
	pending.value = read().filter((e) => !sending.has(key(e)));
}
function write(e: Entry) {
	try {
		localStorage.setItem(key(e), JSON.stringify(e));
	} catch {
		throw new Error("Free browser storage to save this message and retry.");
	}
}
function remove(e: Entry) {
	delay = 2000;
	localStorage.removeItem(key(e));
	refresh();
}
function lockName(e: Entry) {
	return PREFIX + e.owner + e.target;
}
function locked<T>(e: Entry, fn: () => Promise<T>) {
	return navigator.locks ? navigator.locks.request(lockName(e), fn) : fn();
}
function first(e: Entry) {
	return read().find((x) => x.owner === e.owner && x.target === e.target);
}
let timer: ReturnType<typeof setTimeout> | undefined;
let delay = 2000;
function schedule() {
	clearTimeout(timer);
	const seen = new Set<string>();
	for (const e of read()) {
		if (e.owner !== ownerOf(hello.peek()) || seen.has(e.target)) continue;
		seen.add(e.target);
		if (e.error || sending.has(key(e))) continue;
		timer = setTimeout(() => void drain(), delay);
		return;
	}
}
function enqueue(req: SendRequest, label: string, owner: string) {
	const target = req.ids![0]!;
	const tail = read()
		.filter((e) => e.owner === owner && e.target === target)
		.at(-1);
	const item: Entry = {
		req,
		label,
		owner,
		target,
		verified: hasSessionToken(),
		createdAt: queryClient.getQueryData<AgentRow>(keys.agent(target))
			?.createdAt,
		at: Math.max(Date.now(), (tail?.at ?? 0) + 1),
	};
	write(item);
	return item;
}

// The composer calls this only for an exact recipient. Authorize before
// journaling the POST, so dismissing a proof prompt never schedules a send.
export async function sendDirect(req: SendRequest, label: string) {
	const owner = ownerOf(hello.peek());
	if (
		!owner ||
		!req.clientId ||
		req.ids?.length !== 1 ||
		req.dryRun ||
		req.resolveToken ||
		req.to
	)
		return api.send(req);
	const kind = failure.peek()?.kind;
	if (
		kind === "offline" ||
		kind === "daemon-down" ||
		!navigator.onLine ||
		ownerOf(queryClient.getQueryData<Hello>(keys.hello())) !== owner
	) {
		enqueue(req, label, owner);
		refresh();
		schedule();
		return queued;
	}
	return api.send(req, async (post) => {
		const e = enqueue(req, label, owner);
		sending.add(key(e));
		try {
			return await locked(e, async () => {
				if (first(e)?.req.clientId !== req.clientId) return queued;
				try {
					const result = await post();
					remove(e);
					return result;
				} catch (err) {
					if (transient(err)) return queued;
					remove(e);
					throw err;
				}
			});
		} finally {
			sending.delete(key(e));
			refresh();
			schedule();
		}
	});
}

export async function cancel(e: Entry) {
	await locked(e, async () => remove(e));
	schedule();
}
async function deliver(e: Entry, manual: boolean, verified: boolean) {
	const send = async () => {
		const head = first(e);
		if (!head || key(head) !== key(e) || (head.error && !manual)) return;
		try {
			// PID-only names can point at a different process after a reboot.
			if (
				!manual &&
				(Date.now() - e.at > MAX_AGE ||
					(/:pid:\d+/.test(e.target) &&
						(!e.createdAt ||
							(await api.agent(e.target)).createdAt !== e.createdAt)))
			) {
				write({
					...e,
					error: "Check that this is still the right session before retrying.",
				});
				return;
			}
			if (
				!manual &&
				(e.verified !== verified ||
					e.verified !== hasSessionToken() ||
					(!e.verified &&
						(!skippedForSends.peek() || hello.peek()?.sharedAccess)))
			) {
				write({ ...e, error: "Confirm your identity to retry." });
				return;
			}
			const r = manual
				? await api.send(e.req)
				: normalizeSend(
						await request<SendResponse>("/send", {
							method: "POST",
							body: e.req,
							signal: AbortSignal.timeout(20000),
						}),
					);
			if (!r.messageId) {
				write({ ...e, error: "Review the recipient before retrying." });
				return;
			}
			remove(e);
			noteSent(r.messageId);
			for (const queryKey of [keys.queue(e.target), keys.transcript(e.target)])
				void queryClient.invalidateQueries({ queryKey });
		} catch (err) {
			if (transient(err)) {
				delay = Math.min(60000, delay * 2);
				return;
			}
			write({
				...e,
				error:
					err instanceof ApiError ? err.message : "Retry sending when ready.",
			});
		}
	};
	// A waiting tab can still see the old localStorage snapshot on WebKit.
	// Skip concurrent drains and let the storage event reschedule any remainder.
	if (navigator.locks) {
		await navigator.locks.request(lockName(e), { ifAvailable: true }, (lock) =>
			lock ? send() : undefined,
		);
	} else await send();
}
let busy = false;
let asked: Entry[] = [];
export async function drain(manual?: Entry) {
	if (busy && manual) asked.push(manual);
	if (busy || !navigator.onLine) return;
	const items = read().filter(
		(e) => !sending.has(key(e)) && e.owner === ownerOf(hello.peek()),
	);
	if (!items.length || (!manual && items.every((e) => e.error))) return;
	busy = true;
	try {
		await sessionReady();
		// Never replay using a cached identity. Check the live host before POST.
		const h = await api.hello(AbortSignal.timeout(10000));
		const owner = ownerOf(h);
		if (owner !== ownerOf(hello.peek())) return;
		for (const e of items) {
			if (e.owner !== owner || (manual && key(e) !== key(manual))) continue;
			await deliver(e, !!manual, !!h.session);
		}
	} catch {
		delay = Math.min(60000, delay * 2);
	} finally {
		busy = false;
		refresh();
		schedule();
		// Retry was tapped during this run.
		const next = asked;
		asked = [];
		for (const e of next) void drain(e);
	}
}

export function startOutbox() {
	const wake = () => {
		refresh();
		if (pending.peek().length) void drain();
	};
	addEventListener("online", wake);
	addEventListener("pageshow", wake);
	window.addEventListener("storage", (ev) => {
		if (ev.key?.startsWith(PREFIX)) {
			refresh();
			schedule();
		}
	});
	document.addEventListener("visibilitychange", () => {
		if (!document.hidden) wake();
	});
	hello.subscribe(wake);
	wake();
}
