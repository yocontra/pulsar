import { signal } from "../base/signals.ts";

const KEY = "pulsar.sentHere";
const sentVersion = signal(0);

function read(): string[] {
	try {
		return JSON.parse(sessionStorage.getItem(KEY) ?? "[]") as string[];
	} catch {
		return [];
	}
}

export function noteSent(id: string) {
	try {
		const ids = [...read().filter((x) => x !== id), id].slice(-50);
		sessionStorage.setItem(KEY, JSON.stringify(ids));
	} catch {}
	sentVersion.value++;
}

export function sentHere(id: string): boolean {
	sentVersion.value;
	return read().includes(id);
}
