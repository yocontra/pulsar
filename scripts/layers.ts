/**
 * Builds the package graph of the repo from its import statements and gives
 * each package a layer. Nothing here is written by hand: the nodes, the edges
 * and the layers all come from the code.
 *
 *   bun scripts/layers.ts            write docs/layers.md
 *   bun scripts/layers.ts --check    fail if docs/layers.md is stale, or if a
 *                                    cycle is not in scripts/layers-baseline.json
 *   bun scripts/layers.ts --baseline write the current cycles as the baseline
 *   bun scripts/layers.ts --why a b  print the imports from package a to b
 */
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join, relative, resolve } from "node:path";
import ts from "typescript";

const ROOT = join(import.meta.dir, "..");
const OUT = join(ROOT, "docs/layers.md");
const BASELINE = join(ROOT, "scripts/layers-baseline.json");

/** Source trees. A package is a directory directly below `dir`; a file directly
 * in `dir` is a package of its own. */
const TREES = [
	{ name: "src", dir: "src" },
	{ name: "web", dir: "web/src" },
];

export type Kind = "value" | "type" | "dynamic";
export type Import = { from: string; to: string; kind: Kind };
export type Graph = {
	packages: string[];
	files: Map<string, number>;
	/** package -> package -> the imports between them */
	edges: Map<string, Map<string, Import[]>>;
};

const posix = (p: string) => p.replaceAll("\\", "/");

export function packageOf(file: string): string | undefined {
	for (const tree of TREES) {
		if (!file.startsWith(`${tree.dir}/`)) continue;
		const rest = file.slice(tree.dir.length + 1).split("/");
		return `${tree.name}/${rest[0]}`;
	}
	return undefined;
}

function importsOf(file: string, text: string): { path: string; kind: Kind }[] {
	const source = ts.createSourceFile(
		file,
		text,
		ts.ScriptTarget.Latest,
		false,
		file.endsWith("x") ? ts.ScriptKind.TSX : ts.ScriptKind.TS,
	);
	const found: { path: string; kind: Kind }[] = [];
	const visit = (node: ts.Node) => {
		if (
			ts.isImportDeclaration(node) &&
			ts.isStringLiteral(node.moduleSpecifier)
		) {
			const clause = node.importClause;
			const named =
				clause?.namedBindings && ts.isNamedImports(clause.namedBindings)
					? clause.namedBindings.elements
					: undefined;
			const typeOnly =
				!!clause &&
				(clause.phaseModifier === ts.SyntaxKind.TypeKeyword ||
					(!clause.name &&
						!!named &&
						named.length > 0 &&
						named.every((e) => e.isTypeOnly)));
			found.push({
				path: node.moduleSpecifier.text,
				kind: typeOnly ? "type" : "value",
			});
		} else if (
			ts.isExportDeclaration(node) &&
			node.moduleSpecifier &&
			ts.isStringLiteral(node.moduleSpecifier)
		) {
			const named =
				node.exportClause && ts.isNamedExports(node.exportClause)
					? node.exportClause.elements
					: undefined;
			const typeOnly =
				node.isTypeOnly ||
				(!!named && named.length > 0 && named.every((e) => e.isTypeOnly));
			found.push({
				path: node.moduleSpecifier.text,
				kind: typeOnly ? "type" : "value",
			});
		} else if (
			ts.isCallExpression(node) &&
			node.expression.kind === ts.SyntaxKind.ImportKeyword &&
			node.arguments[0] &&
			ts.isStringLiteralLike(node.arguments[0])
		) {
			found.push({ path: node.arguments[0].text, kind: "dynamic" });
		} else if (
			ts.isImportTypeNode(node) &&
			ts.isLiteralTypeNode(node.argument) &&
			ts.isStringLiteral(node.argument.literal)
		) {
			found.push({ path: node.argument.literal.text, kind: "type" });
		}
		ts.forEachChild(node, visit);
	};
	visit(source);
	return found;
}

function resolveImport(from: string, path: string): string | undefined {
	if (!path.startsWith(".")) return undefined;
	const base = posix(relative(ROOT, resolve(ROOT, dirname(from), path)));
	const tries = [
		base,
		`${base}.ts`,
		`${base}.tsx`,
		`${base}/index.ts`,
		`${base}/index.tsx`,
		base.replace(/\.js$/, ".ts"),
		base.replace(/\.jsx?$/, ".tsx"),
	];
	return tries.find((t) => /\.tsx?$/.test(t) && existsSync(join(ROOT, t)));
}

export function buildGraph(): Graph {
	const files = new Map<string, number>();
	const edges: Graph["edges"] = new Map();
	const glob = new Bun.Glob("**/*.{ts,tsx}");
	for (const tree of TREES) {
		const list = Array.from(glob.scanSync({ cwd: join(ROOT, tree.dir) }))
			.map((f) => `${tree.dir}/${posix(f)}`)
			.filter((f) => !f.endsWith(".d.ts"))
			.sort();
		for (const file of list) {
			const pkg = packageOf(file);
			if (!pkg) continue;
			files.set(pkg, (files.get(pkg) ?? 0) + 1);
			for (const imp of importsOf(
				file,
				readFileSync(join(ROOT, file), "utf8"),
			)) {
				const to = resolveImport(file, imp.path);
				const target = to && packageOf(to);
				if (!to || !target || target === pkg) continue;
				const out = edges.get(pkg) ?? new Map<string, Import[]>();
				edges.set(pkg, out);
				const between = out.get(target) ?? [];
				out.set(target, between);
				between.push({ from: file, to, kind: imp.kind });
			}
		}
	}
	return { packages: [...files.keys()].sort(), files, edges };
}

/** Strongly connected components (Tarjan), each sorted, in a stable order. */
export function components(
	nodes: string[],
	next: (n: string) => string[],
): string[][] {
	let counter = 0;
	const index = new Map<string, number>();
	const low = new Map<string, number>();
	const stack: string[] = [];
	const on = new Set<string>();
	const out: string[][] = [];
	const visit = (v: string) => {
		index.set(v, counter);
		low.set(v, counter++);
		stack.push(v);
		on.add(v);
		for (const w of next(v)) {
			if (!index.has(w)) {
				visit(w);
				low.set(v, Math.min(low.get(v)!, low.get(w)!));
			} else if (on.has(w)) low.set(v, Math.min(low.get(v)!, index.get(w)!));
		}
		if (low.get(v) !== index.get(v)) return;
		const group: string[] = [];
		for (;;) {
			const w = stack.pop()!;
			on.delete(w);
			group.push(w);
			if (w === v) break;
		}
		out.push(group.sort());
	};
	for (const n of nodes) if (!index.has(n)) visit(n);
	return out.sort((a, b) => a[0]!.localeCompare(b[0]!));
}

export type Layout = {
	/** package -> layer; 0 imports nothing in the repo */
	layer: Map<string, number>;
	/** groups of packages that import each other */
	cycles: string[][];
};

/** The layer of a package is one more than the highest layer it imports.
 * Packages in a cycle cannot be ordered, so they share a layer. */
export function layout(graph: Graph): Layout {
	const next = (n: string) => [...(graph.edges.get(n)?.keys() ?? [])].sort();
	const groups = components(graph.packages, next);
	const groupOf = new Map<string, string[]>();
	for (const g of groups) for (const n of g) groupOf.set(n, g);
	const depth = new Map<string[], number>();
	const measure = (g: string[]): number => {
		const known = depth.get(g);
		if (known !== undefined) return known;
		let d = 0;
		for (const n of g)
			for (const m of next(n)) {
				const other = groupOf.get(m)!;
				if (other !== g) d = Math.max(d, measure(other) + 1);
			}
		depth.set(g, d);
		return d;
	};
	const layer = new Map<string, number>();
	for (const g of groups) for (const n of g) layer.set(n, measure(g));
	return { layer, cycles: groups.filter((g) => g.length > 1) };
}

const kinds = (list: Import[]) => {
	const n = { value: 0, type: 0, dynamic: 0 };
	for (const i of list) n[i.kind]++;
	return n;
};

/** The package pairs inside cycles, as "a -> b". This is what the baseline holds. */
export function cycleEdges(graph: Graph, cycles: string[][]): string[] {
	const out: string[] = [];
	for (const group of cycles) {
		const inGroup = new Set(group);
		for (const a of group)
			for (const b of graph.edges.get(a)?.keys() ?? [])
				if (inGroup.has(b)) out.push(`${a} -> ${b}`);
	}
	return out.sort();
}

export function render(graph: Graph, plan: Layout): string {
	const top = Math.max(0, ...plan.layer.values());
	const inCycle = new Map<string, number>();
	plan.cycles.forEach((g, i) => {
		for (const n of g) inCycle.set(n, i + 1);
	});
	const lines: string[] = [
		"# Package layers",
		"",
		"<!-- Generated by `bun scripts/layers.ts` from the import statements. Do not edit. -->",
		"",
		"A package is a directory directly below `src/` or `web/src/`. A file directly in one of them is a package of its own.",
		"A package's layer is one more than the highest layer that it imports, so an import always points to a lower layer.",
		"Packages that import each other cannot be ordered. They share a layer and are listed under Cycles.",
		"Type-only imports count: they are compile-time dependencies.",
		"",
		`${graph.packages.length} packages, ${top + 1} layers, ${plan.cycles.length} cycles.`,
		"",
		"## Layers",
		"",
		"| Layer | Package | Files | Imports (lower layers) | Cycle |",
		"| --- | --- | --- | --- | --- |",
	];
	for (let l = top; l >= 0; l--)
		for (const p of graph.packages) {
			if (plan.layer.get(p) !== l) continue;
			const to = [...(graph.edges.get(p)?.keys() ?? [])].sort();
			lines.push(
				`| ${l} | \`${p}\` | ${graph.files.get(p)} | ${to.map((t) => `\`${t}\``).join(" ") || "-"} | ${inCycle.get(p) ?? ""} |`,
			);
		}
	lines.push("", "## Cycles", "");
	if (plan.cycles.length === 0) lines.push("None.");
	plan.cycles.forEach((group, i) => {
		const inGroup = new Set(group);
		lines.push(
			`### Cycle ${i + 1}: ${group.length} packages`,
			"",
			"| From | To | Value | Type | Dynamic |",
			"| --- | --- | --- | --- | --- |",
		);
		for (const a of group)
			for (const [b, list] of [...(graph.edges.get(a) ?? [])].sort()) {
				if (!inGroup.has(b)) continue;
				const n = kinds(list);
				lines.push(
					`| \`${a}\` | \`${b}\` | ${n.value} | ${n.type} | ${n.dynamic} |`,
				);
			}
		lines.push("");
	});
	lines.push("## Graph", "", "```mermaid", "flowchart BT");
	const id = (p: string) => p.replace(/[^A-Za-z0-9]/g, "_");
	for (let l = 0; l <= top; l++) {
		lines.push(`  subgraph L${l}["Layer ${l}"]`);
		for (const p of graph.packages)
			if (plan.layer.get(p) === l) lines.push(`    ${id(p)}["${p}"]`);
		lines.push("  end");
	}
	for (const a of graph.packages)
		for (const b of [...(graph.edges.get(a)?.keys() ?? [])].sort())
			lines.push(`  ${id(a)} --> ${id(b)}`);
	lines.push("```", "");
	return lines.join("\n");
}

function readBaseline(): string[] {
	return existsSync(BASELINE)
		? (JSON.parse(readFileSync(BASELINE, "utf8")) as string[])
		: [];
}

if (import.meta.main) {
	const graph = buildGraph();
	const plan = layout(graph);
	const text = render(graph, plan);
	const cyclic = cycleEdges(graph, plan.cycles);
	const [mode, a, b] = process.argv.slice(2);
	if (mode === "--why" && a && b) {
		for (const i of graph.edges.get(a)?.get(b) ?? [])
			console.log(`${i.kind.padEnd(7)} ${i.from} -> ${i.to}`);
	} else if (mode === "--baseline") {
		writeFileSync(BASELINE, `${JSON.stringify(cyclic, null, "\t")}\n`);
		console.log(`baseline: ${cyclic.length} package pairs in cycles`);
	} else if (mode === "--check") {
		const allowed = new Set(readBaseline());
		const added = cyclic.filter((e) => !allowed.has(e));
		const gone = [...allowed].filter((e) => !cyclic.includes(e));
		const stale =
			!existsSync(OUT) ||
			readFileSync(OUT, "utf8").replaceAll("\r\n", "\n") !== text;
		for (const e of added) console.error(`new import inside a cycle: ${e}`);
		for (const e of gone)
			console.error(`no longer in a cycle, remove it from the baseline: ${e}`);
		if (stale)
			console.error("docs/layers.md is stale: run `bun scripts/layers.ts`");
		if (added.length || gone.length || stale) process.exit(1);
		console.log(
			`layers: ${graph.packages.length} packages, ${plan.cycles.length} cycles, all in the baseline`,
		);
	} else {
		writeFileSync(OUT, text);
		console.log(
			`${graph.packages.length} packages, ${Math.max(0, ...plan.layer.values()) + 1} layers, ${plan.cycles.length} cycles`,
		);
	}
}
