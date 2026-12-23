import { expect, test } from "bun:test";
import { staticImports } from "../scripts/dist-graph.ts";

test("staticImports finds an import that directly follows a comment", () => {
	const chunk =
		'import{a}from"./a.js";/* empty css             */import{b as c}from"./b.js";import"./c.js";var x=1;';
	expect(staticImports(chunk)).toEqual(["./a.js", "./b.js", "./c.js"]);
});

test("staticImports ignores a dynamic import", () => {
	expect(staticImports('var a=()=>import("./lazy.js");')).toEqual([]);
});
