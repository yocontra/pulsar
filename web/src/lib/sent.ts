import { signal } from "../base/signals.ts";
import {
	readJsonStorage,
	sessionStore,
	writeJsonStorage,
} from "../base/storage.ts";

const KEY = "pulsar.sentHere";
const sentVersion = signal(0);

const read = () => readJsonStorage<string[]>(KEY, [], sessionStore());

export function noteSent(id: string) {
	const ids = [...read().filter((x) => x !== id), id].slice(-50);
	writeJsonStorage(KEY, ids, sessionStore());
	sentVersion.value++;
}

export function sentHere(id: string): boolean {
	sentVersion.value;
	return read().includes(id);
}
