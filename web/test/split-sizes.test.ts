import { afterEach, expect, test } from "bun:test";
import {
	addSplitPane,
	exitSplit,
	setSplitLayout,
	setSplitSizes,
	splitSizes,
} from "../src/lib/splits.ts";

afterEach(() => {
	exitSplit();
	setSplitLayout("horizontal");
});

test("bad sizes of three grid panes fall back to two even rows", () => {
	for (let i = 0; i < 2; i++) addSplitPane({ view: "home" });
	setSplitLayout("grid");
	setSplitSizes([Number.NaN, 25, 50]);
	expect(splitSizes.value).toEqual([25, 25, 50]);
	setSplitLayout("horizontal");
	setSplitSizes([10, 45, 45]);
	expect(splitSizes.value).toEqual([33.3, 33.3, 33.4]);
});
