import { useSyncExternalStore } from "react";

export const LOCAL_PREFIX = "local:";

export type LocalSendState = "sending" | "sent" | "failed";

export interface LocalSend {
	state: LocalSendState;
	error?: string;
	retry: () => void;
	discard: () => void;
}

const sends = new Map<string, LocalSend>();
const listeners = new Set<() => void>();

function notify() {
	for (const fn of listeners) fn();
}

export function setLocalSend(id: string, s: LocalSend | null) {
	if (s) sends.set(id, s);
	else if (!sends.delete(id)) return;
	notify();
}

export const localSend = (id: string): LocalSend | null =>
	sends.get(id) ?? null;

export const localHeld = (id: string): LocalSendState | null =>
	sends.get(id)?.state ?? null;

const baselines = new Map<string, ReadonlySet<string>>();

export function setLocalBaseline(id: string, ids: ReadonlySet<string> | null) {
	if (ids) baselines.set(id, ids);
	else baselines.delete(id);
}

export const localBaseline = (id: string): ReadonlySet<string> | undefined =>
	baselines.get(id);

function subscribe(fn: () => void) {
	listeners.add(fn);
	return () => listeners.delete(fn);
}

export function useLocalSend(id: string): LocalSend | null {
	const get = () => localSend(id);
	return useSyncExternalStore(subscribe, get, get);
}

const stopping = new Set<string>();

export function setStopping(id: string, on: boolean) {
	if (on === stopping.has(id)) return;
	if (on) stopping.add(id);
	else stopping.delete(id);
	notify();
}

export const isStopping = (id: string) => stopping.has(id);

export const sendsPending = () =>
	stopping.size > 0 || [...sends.values()].some((s) => s.state !== "sent");

export function useStopping(id: string): boolean {
	const get = () => stopping.has(id);
	return useSyncExternalStore(subscribe, get, get);
}

let stopAsked: string | null = null;

export function askStop(id: string) {
	stopAsked = id;
	dispatchEvent(new CustomEvent("pulsar:stop", { detail: id }));
}

export function takeStopAsk(id: string): boolean {
	if (stopAsked !== id) return false;
	stopAsked = null;
	return true;
}
