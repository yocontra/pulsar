import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { runInNewContext } from "node:vm";

const SOURCE = readFileSync(
	join(import.meta.dir, "..", "web", "public", "sw.js"),
	"utf8",
);
interface Shown {
	title: string;
	opts: {
		body: string;
		tag: string;
		silent?: boolean;
		renotify?: boolean;
		data: unknown;
	};
}

function worker(
	opts: {
		closed?: boolean;
		ua?: string;
		focused?: boolean;
		turns?: Record<string, string>;
	} = {},
) {
	const fetched: string[] = [];
	const badges: number[] = [];
	const handlers = new Map<string, (e: unknown) => void>();
	const shown: Shown[] = [];
	const navigated: string[] = [];
	const tab = {
		url: "https://studio.example.ts.net/#/",
		focused: opts.focused ?? false,
		visibilityState: opts.focused ? "visible" : "hidden",
		focus: async () => {},
		navigate: async (url: string) => {
			navigated.push(url);
		},
	};
	runInNewContext(SOURCE, {
		self: {
			addEventListener: (name: string, fn: (e: unknown) => void) =>
				handlers.set(name, fn),
			navigator: {
				setAppBadge: async (count: number) => {
					badges.push(count);
				},
				userAgent: opts.ua ?? "Mozilla/5.0 Chrome/140.0 Safari/537",
			},
			registration: {
				showNotification: async (title: string, o: Shown["opts"]) => {
					shown.push({ title, opts: o });
				},
			},
			clients: {
				matchAll: async () => (opts.closed ? [] : [tab]),
				openWindow: async (url: string) => {
					navigated.push(url);
				},
			},
		},
		location: { origin: "https://studio.example.ts.net" },
		URL,
		Set,
		Promise,
		Date,
		fetch: async (url: string) => {
			fetched.push(url);
			const agentId =
				opts.turns?.[decodeURIComponent(url.split("/").pop() ?? "")];
			return agentId
				? { ok: true, json: async () => ({ agentId }) }
				: { ok: false };
		},
		setTimeout,
	});
	const fire = async (name: string, event: Record<string, unknown>) => {
		const waits: Promise<unknown>[] = [];
		handlers.get(name)!({
			...event,
			waitUntil: (p: Promise<unknown>) => waits.push(p),
		});
		await Promise.all(waits);
	};
	return {
		badges,
		shown,
		navigated,
		fetched,
		fire,
		push: (data: unknown) => fire("push", { data: { json: () => data } }),
	};
}

const SAFARI_UA =
	"Mozilla/5.0 (iPhone) AppleWebKit/605.1.15 Version/26.0 Mobile Safari/604.1";

describe("sw.js notifications", () => {
	test("finished, failed, malformed, focus/Safari gating, and turn-ref click resolution", async () => {
		const w = worker({ turns: { r2: "m2/codex:t" } });
		await w.push({ kind: "finished", ref: "r1" });
		await w.push({ kind: "failed", ref: "r2", sound: true });
		await w.push({ kind: "finished" });
		await w.push({ kind: "finished", ref: 5 });
		expect(w.shown).toHaveLength(2);
		expect(w.shown[0]!.title).toBe("An agent finished");
		expect(w.shown[0]!.opts).toMatchObject({
			tag: "turn:r1",
			silent: true,
			data: { turn: "r1" },
		});
		expect(w.shown[1]!.title).toBe("An agent stopped with an error");
		expect(w.shown[1]!.opts).toMatchObject({ tag: "turn:r2", silent: false });

		await w.fire("notificationclick", {
			notification: { close: () => {}, data: { turn: "r2" } },
		});
		await w.fire("notificationclick", {
			notification: { close: () => {}, data: { turn: "gone" } },
		});
		expect(w.fetched).toEqual([
			"/api/v1/push/turns/r2",
			"/api/v1/push/turns/gone",
		]);
		expect(w.navigated).toEqual([
			`/#/a/${encodeURIComponent("m2/codex:t")}`,
			"/",
		]);

		const chrome = worker({ focused: true });
		await chrome.push({ kind: "finished", ref: "r1" });
		expect(chrome.shown).toHaveLength(0);
		const safari = worker({ focused: true, ua: SAFARI_UA });
		await safari.push({ kind: "finished", ref: "r1" });
		expect(safari.shown).toHaveLength(1);
	});

	test("daemon text/links, cross-origin rejection, and usage limit notifications", async () => {
		const w = worker();
		await w.push({
			kind: "approval",
			id: "req-1",
			badge: 1,
			title: "Approval needed",
			body: "Open Pulsar to review.",
			tag: "agent:R1",
			url: "/#/approval/claude%3As1",
		});
		await w.push({
			kind: "finished",
			ref: "R1",
			title: "auth-fix finished",
			body: "Fixed race. · web · 4m",
			tag: "agent:R1",
			url: "/#/a/claude%3As1",
		});
		await w.push({
			kind: "finished",
			ref: "R2",
			title: 5,
			body: "",
			url: "https://evil.example/",
		});
		expect(w.shown[0]).toMatchObject({
			title: "Approval needed",
			opts: { body: "Open Pulsar to review.", tag: "agent:R1" },
		});
		expect(w.shown[1]).toMatchObject({
			title: "auth-fix finished",
			opts: { renotify: true, silent: true },
		});
		expect(w.shown[2]).toMatchObject({
			title: "An agent finished",
			opts: {
				body: "Tap for the turn summary.",
				tag: "turn:R2",
				data: { turn: "R2" },
			},
		});
		await w.fire("notificationclick", {
			notification: { close: () => {}, data: w.shown[0]!.opts.data },
		});
		expect(w.fetched).toEqual([]);
		expect(w.navigated).toEqual(["/#/approval/claude%3As1"]);

		const lim = worker();
		await lim.push({ kind: "limit", level: 95 });
		await lim.push({ kind: "limit", level: 100, reached: true });
		await lim.push({ kind: "limit" });
		expect(lim.shown.map((n) => [n.title, n.opts.tag])).toEqual([
			["A usage limit passed 95%", "limit"],
			["A usage limit was reached", "limit"],
		]);
		await lim.fire("notificationclick", {
			notification: { close: () => {}, data: { limit: true } },
		});
		expect(lim.navigated).toEqual(["/#/usage"]);

		const c = worker({ focused: true });
		await c.push({ kind: "limit", level: 80 });
		expect(c.shown).toHaveLength(0);
		const s = worker({ focused: true, ua: SAFARI_UA });
		await s.push({ kind: "limit", level: 80 });
		expect(s.shown).toHaveLength(1);
	});
});

test("an operator digest sets the app badge and opens Needs You from a closed app", async () => {
	const w = worker({ closed: true, ua: SAFARI_UA });
	await w.push({
		kind: "approval",
		id: "operator-summary",
		badge: 3,
		title: "3 requests from 2 agents",
		body: "Open Pulsar to review.",
		tag: "operator-digest",
		url: "/#/needs",
	});
	expect(w.badges).toEqual([3]);
	expect(w.shown).toMatchObject([
		{
			title: "3 requests from 2 agents",
			opts: { tag: "operator-digest", body: "Open Pulsar to review." },
		},
	]);
	await w.fire("notificationclick", {
		notification: { close: () => {}, data: w.shown[0]!.opts.data },
	});
	expect(w.fetched).toBeEmpty();
	expect(w.navigated).toEqual(["/#/needs"]);
});
