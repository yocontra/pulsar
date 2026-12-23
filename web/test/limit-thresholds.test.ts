import { expect, test } from "bun:test";
import {
	addThreshold,
	digitsOnly,
	removeThreshold,
} from "../src/features/limits/thresholds.ts";

test("the Add field keeps digits only", () => {
	expect(["abc", "7x0", " 90% ", "1,2", "-5", "12345"].map(digitsOnly)).toEqual(
		["", "70", "90", "12", "5", "123"],
	);
});

test("a new value is added in order", () => {
	expect(addThreshold([80, 95], "50")).toEqual({
		ok: true,
		thresholds: [50, 80, 95],
	});
	expect(addThreshold([95, 80], "90%")).toEqual({
		ok: true,
		thresholds: [80, 90, 95],
	});
	expect(addThreshold([], "1")).toEqual({ ok: true, thresholds: [1] });
	expect(addThreshold([50], "99")).toEqual({ ok: true, thresholds: [50, 99] });
});

test("a wrong value is refused with a sentence", () => {
	const why = (current: number[], text: string) => {
		const r = addThreshold(current, text);
		return r.ok ? null : r.why;
	};
	for (const bad of ["", " ", "abc", "5.5", "-3", "1e1", "8 0"])
		expect(why([80], bad)).toBe("Type a whole number from 1 to 99.");
	expect(why([80], "0")).toBe("0% is not allowed. Use a number from 1 to 99.");
	expect(why([80], "100")).toBe(
		"100% is not allowed. Use a number from 1 to 99.",
	);
	expect(why([80, 95], "80")).toBe("80% is already in the list.");
	expect(why([80, 95], "080")).toBe("80% is already in the list.");
	expect(why([50, 80, 95], "60")).toBe(
		"You can have 3 values at most. Remove one first.",
	);
	// A duplicate is named before the count.
	expect(why([50, 80, 95], "50")).toBe("50% is already in the list.");
});

test("a value is removed, but not the last one", () => {
	expect(removeThreshold([95, 50, 80], 80)).toEqual({
		ok: true,
		thresholds: [50, 95],
	});
	expect(removeThreshold([80], 80)).toEqual({
		ok: false,
		why: "Keep one value at least. Add another first.",
	});
	const input = [80, 95];
	removeThreshold(input, 80);
	addThreshold(input, "10");
	expect(input).toEqual([80, 95]);
});
