import { effect } from "../base/signals.ts";
import { readStorage, writeStorage } from "../base/storage.ts";
import { streamState } from "./store.ts";

const KEY = "pulsar.lastLive";
let timer: ReturnType<typeof setInterval> | undefined;
const mark = () => writeStorage(KEY, String(Date.now()));

// While the stream is open the data on screen is current. Keep the time, so
// the offline strip can say how old the saved data is, also after a reload.
effect(() => {
	clearInterval(timer);
	timer = undefined;
	if (streamState.value !== "open") return;
	mark();
	timer = setInterval(mark, 30_000);
});

/** When the data on screen was last current, or null if never recorded. */
export function lastLive(): number | null {
	const t = Number(readStorage(KEY));
	return Number.isFinite(t) && t > 0 ? t : null;
}
