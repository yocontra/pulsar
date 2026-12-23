import { expect, test } from "bun:test";
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import {
	buildGraph,
	components,
	cycleEdges,
	layout,
	render,
} from "../scripts/layers.ts";

const ROOT = join(import.meta.dir, "..");
const graph = buildGraph();
const plan = layout(graph);

test("docs/layers.md matches the imports in the code", () => {
	const file = join(ROOT, "docs/layers.md");
	const saved = existsSync(file)
		? readFileSync(file, "utf8").replaceAll("\r\n", "\n")
		: "";
	// Run `bun scripts/layers.ts` after a change to the imports between packages.
	expect(saved === render(graph, plan)).toBe(true);
});

test("an import never points to a higher layer", () => {
	for (const [from, out] of graph.edges)
		for (const to of out.keys())
			expect(plan.layer.get(to)!).toBeLessThanOrEqual(plan.layer.get(from)!);
});

test("no package pair joins a cycle that is not in the baseline", () => {
	const allowed = JSON.parse(
		readFileSync(join(ROOT, "scripts/layers-baseline.json"), "utf8"),
	) as string[];
	// A fix removes pairs: run `bun scripts/layers.ts --baseline` with it.
	expect(cycleEdges(graph, plan.cycles)).toEqual(allowed);
});

test("components finds a cycle and keeps the rest apart", () => {
	const next = (n: string) =>
		({ a: ["b"], b: ["c"], c: ["a", "d"], d: [] })[n] ?? [];
	expect(components(["a", "b", "c", "d"], next)).toEqual([
		["a", "b", "c"],
		["d"],
	]);
});
