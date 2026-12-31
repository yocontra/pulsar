import "./window-shim.ts";
import { describe, expect, test } from "bun:test";
import { renderToStaticMarkup } from "react-dom/server";
import type { AgentRow } from "../src/api/types.ts";
import { hrefFor, parseHash } from "../src/lib/hash.ts";
import {
	matchingCommands,
	pageFor,
	pageProps,
	pluginsReady,
	Registry,
	registerCommand,
	registerPage,
	registerSettingsSection,
	registerSlot,
	Slot,
	shownSettingsSections,
	slotEntries,
} from "../src/lib/registry.tsx";

test("plugins are not ready before the app loads them", () => {
	expect(pluginsReady.value).toBe("pending");
});

describe("web registry, slots, settings, commands, and pages", () => {
	test("Registry orders, unregisters, and rejects duplicates", () => {
		const r = new Registry<{ id: string; order?: number }>();
		r.add({ id: "b" });
		const offC = r.add({ id: "c", order: -1 });
		r.add({ id: "a" });
		expect(r.list().map((e) => e.id)).toEqual(["c", "b", "a"]);
		expect(() => r.add({ id: "b" })).toThrow("duplicate");
		offC();
		expect(r.list().map((e) => e.id)).toEqual(["b", "a"]);
	});

	test("Slot renders empty or ordered components with props", () => {
		const agent = { id: "pi:s1", name: "fixer" } as AgentRow;
		expect(slotEntries("session.header")).toEqual([]);
		expect(
			renderToStaticMarkup(
				<Slot name="session.header" agent={agent} mobile={false} />,
			),
		).toBe("");
		const offA = registerSlot("session.header", {
			id: "t-b",
			component: ({ agent: a, mobile }) => (
				<button type="button">
					B {a.name} {String(mobile)}
				</button>
			),
		});
		const offB = registerSlot("session.header", {
			id: "t-a",
			order: -1,
			component: () => <span>A</span>,
		});
		try {
			expect(
				renderToStaticMarkup(
					<Slot name="session.header" agent={agent} mobile />,
				),
			).toBe('<span>A</span><button type="button">B fixer true</button>');
		} finally {
			offA();
			offB();
		}
		expect(slotEntries("session.header")).toEqual([]);
	});

	test("settings sections, Cmd-K commands, and custom pages", () => {
		let on = false;
		const sOffs = [
			registerSettingsSection({
				id: "t-both",
				title: "Both",
				desktop: () => <p>d</p>,
				phone: () => <p>p</p>,
			}),
			registerSettingsSection({
				id: "t-desk",
				title: "Desk",
				desktop: () => <p>d</p>,
			}),
			registerSettingsSection({
				id: "t-when",
				title: "When",
				phone: () => <p>p</p>,
				when: () => on,
			}),
		];
		try {
			expect(shownSettingsSections(false).map((s) => s.id)).toEqual([
				"t-both",
				"t-desk",
			]);
			expect(shownSettingsSections(true).map((s) => s.id)).toEqual(["t-both"]);
			on = true;
			expect(shownSettingsSections(true).map((s) => s.id)).toEqual([
				"t-both",
				"t-when",
			]);
		} finally {
			for (const off of sOffs) off();
		}

		const cOffs = [
			registerCommand({
				id: "t-usage",
				label: "Show usage",
				keywords: ["cost", "tokens"],
				run: () => {},
			}),
			registerCommand({ id: "t-new", label: "New agent", run: () => {} }),
			registerCommand({
				id: "t-hidden",
				label: "Hidden usage",
				when: () => false,
				run: () => {},
			}),
		];
		try {
			const ids = (q: string) => matchingCommands(q).map((c) => c.id);
			expect([
				ids(""),
				ids("usage"),
				ids("show COST"),
				ids("new cost"),
			]).toEqual([["t-usage", "t-new"], ["t-usage"], ["t-usage"], []]);
		} finally {
			for (const off of cOffs) off();
		}

		expect(parseHash("#/usage")).toEqual({ view: "notfound", path: "usage" });
		const Desk = () => <p>usage</p>;
		const off = registerPage({ name: "usage", desktop: Desk });
		try {
			const r = parseHash("#/usage/7%2Fd?group=model&x=1");
			expect(r).toEqual({
				view: "page",
				name: "usage",
				arg: "7/d",
				params: { group: "model", x: "1" },
			});
			expect(parseHash(hrefFor(r))).toEqual(r);
			expect(parseHash("#/usage")).toEqual({ view: "page", name: "usage" });
			expect(hrefFor({ view: "page", name: "usage" })).toBe("#/usage");
			expect(pageFor(r)?.desktop).toBe(Desk);
			if (r.view === "page")
				expect(pageProps(r)).toEqual({
					arg: "7/d",
					params: { group: "model", x: "1" },
				});
			expect(() => registerPage({ name: "settings" })).toThrow();
			expect(() => registerPage({ name: "Bad/Name" })).toThrow();
			expect(() => registerPage({ name: "usage" })).toThrow("duplicate");
		} finally {
			off();
		}
	});
});
