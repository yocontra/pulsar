import { afterEach, expect, test } from "bun:test";
import { FailureScreen } from "../src/desktop/Screens.tsx";
import { html, visible } from "./helpers.tsx";

const g = globalThis as { localStorage?: unknown };
const before = g.localStorage;
afterEach(() => {
	g.localStorage = before;
});

test("a machine with no known activity has no age on the failure screen", () => {
	const machine = (label: string, rollup: unknown) => ({
		id: label,
		kind: "machine",
		label,
		rollup,
	});
	const saved = JSON.stringify([
		machine("new-box", null),
		machine("old-box", { agents: 2, lastActive: Date.now() - 3_600_000 }),
	]);
	g.localStorage = {
		getItem: (k: string) => (k.includes("lastKnown") ? saved : null),
		setItem() {},
		removeItem() {},
	};
	const text = visible(html(<FailureScreen kind="offline" />));
	expect(text).toContain("new-box 0 agents old-box");
	expect(text).toMatch(/old-box 2 agents · seen 1\s?h ago/);
});
