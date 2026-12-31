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
	set hash(hash: string) {
		entries.splice(++at, Infinity, { state: null, hash });
		popped({ state: null });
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

const { back, backBy, holdOverlayBack, navigate, route, stack } = await import(
	"../src/lib/router.ts"
);
const { holdText } = await import("../src/lib/leave.ts");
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

test("a page with unsaved text goes away only after a yes", async () => {
	const file = { view: "agent", id: "a" } as const;
	const leave: [string, () => void, string][] = [
		["back()", () => back(), "#/settings"],
		["backBy()", () => backBy(2), "#/"],
		["browser Back", () => history.go(-1), "#/settings"],
		["browser Back, two pages", () => history.go(-2), "#/"],
		["navigate()", () => navigate({ view: "needs" }), "#/needs"],
		[
			"navigate() in place",
			() => navigate({ view: "needs" }, { replace: true }),
			"#/needs",
		],
		["a link", () => (page.hash = "#/needs"), "#/needs"],
	];
	for (const [how, go, target] of leave) {
		entries.splice(0, Infinity, { state: { depth: 0 }, hash: "#/" });
		at = 0;
		popped({ state: history.state });
		navigate({ view: "settings" });
		navigate(file);
		const here = page.hash;
		let answer = false;
		let asked = 0;
		const top = (pages: { view: string }[]) => pages.at(-1)?.view === "agent";
		const stop = holdText({
			name: "a",
			staysIn: top,
			staysInPanes: () => true,
			ask: async () => {
				asked++;
				return answer;
			},
		});
		go();
		await settle();
		await settle();
		expect([how, asked, page.hash, route.value.view]).toEqual([
			how,
			1,
			here,
			"agent",
		]);
		answer = true;
		go();
		await settle();
		await settle();
		expect([how, asked, page.hash]).toEqual([how, 2, target]);
		stop();
	}
});

test("Back after a link keeps the pages under it", async () => {
	entries.splice(0, Infinity, { state: { depth: 0 }, hash: "#/" });
	at = 0;
	popped({ state: history.state });
	navigate({ view: "settings" });
	navigate({ view: "agent", id: "a" });
	const views = () => stack.value.map((r) => r.view);
	page.hash = "#/needs";
	expect(views()).toEqual(["home", "settings", "needs"]);
	back();
	await settle();
	expect(views()).toEqual(["home", "settings", "agent"]);
	back();
	await settle();
	expect(views()).toEqual(["home", "settings"]);
});

test("Back from a page that a link opened asks too", async () => {
	entries.splice(0, Infinity, { state: { depth: 0 }, hash: "#/" });
	at = 0;
	popped({ state: history.state });
	navigate({ view: "settings" });
	page.hash = "#/needs";
	let asked = 0;
	const stop = holdText({
		name: "a",
		staysIn: (pages) => pages.at(-1)?.view === "needs",
		staysInPanes: () => true,
		ask: async () => ++asked > 1,
	});
	for (const target of ["#/needs", "#/settings"]) {
		history.go(-1);
		await settle();
		await settle();
		expect(page.hash).toBe(target);
	}
	expect(asked).toBe(2);
	stop();
});
