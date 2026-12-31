import { expect, test } from "bun:test";

// A small browser history: `go` moves later, as in a browser.
type Item = { state: Record<string, unknown> | null; hash: string };
const g = globalThis as Record<string, unknown>;
const entries: Item[] = [{ state: { depth: 0 }, hash: "#/" }];
let at = 0;
let popped: (e: unknown) => void = () => {};
const page = {
	get hash() {
		return entries[at]!.hash;
	},
	get href() {
		return `http://x/${this.hash}`;
	},
};
const history = {
	get state() {
		return entries[at]!.state;
	},
	pushState(state: Item["state"], _: string, hash = page.hash) {
		entries.splice(++at, Infinity, { state, hash });
	},
	replaceState(state: Item["state"], _: string, hash = page.hash) {
		entries[at] = { state, hash };
	},
	go(n: number) {
		queueMicrotask(() => {
			at += n;
			popped({ state: history.state });
		});
	},
	back: () => history.go(-1),
};
for (const [name, value] of Object.entries({
	location: page,
	history,
	addEventListener: (type: string, fn: typeof popped) => {
		if (type === "popstate") popped = fn;
	},
}))
	Object.defineProperty(g, name, { value, configurable: true, writable: true });

const { back, backBy, holdOverlayBack, navigate, route } = await import(
	"../src/lib/router.ts"
);
const settle = () => new Promise((ok) => setTimeout(ok, 1));

test("back during the exit of a confirm sheet leaves the page", async () => {
	for (const leave of [() => back(), () => backBy(1)]) {
		navigate({ view: "settings" });
		navigate({ view: "settings", section: "control" });
		let closed = 0;
		const release = holdOverlayBack(() => {
			closed++;
			release();
		});
		leave();
		await settle();
		expect(route.value).toEqual({ view: "settings" });
		// The end of the exit animation must not go back once more.
		release();
		await settle();
		expect([closed, page.hash]).toEqual([1, "#/settings"]);
		back();
		await settle();
		expect(page.hash).toBe("#/");
	}
});
