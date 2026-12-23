import { signal } from "../base/signals.ts";

export const now = signal(Date.now());
let timer: ReturnType<typeof setInterval> | undefined;
function start() {
	clearInterval(timer);
	now.value = Date.now();
	timer = setInterval(() => {
		now.value = Date.now();
	}, 15_000);
}
if (typeof document !== "undefined") {
	document.addEventListener("visibilitychange", () => {
		if (document.hidden) clearInterval(timer);
		else start();
	});
	start();
}
