import { afterEach, expect, test } from "bun:test";
import { isIos } from "../src/settings/push.ts";

const g = globalThis as { navigator: unknown };
const before = Object.getOwnPropertyDescriptor(g, "navigator")!;
afterEach(() => Object.defineProperty(g, "navigator", before));

test("an iPad that calls itself a Mac still counts as iOS", () => {
	const is = (userAgent: string, maxTouchPoints: number) => {
		Object.defineProperty(g, "navigator", {
			value: { userAgent, maxTouchPoints },
			configurable: true,
		});
		return isIos();
	};
	const mac = "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) Safari/605.1.15";
	expect(is(mac, 5)).toBe(true);
	expect(is(mac, 0)).toBe(false);
	expect(is("Mozilla/5.0 (iPhone; CPU iPhone OS 18_0)", 5)).toBe(true);
	expect(is("Mozilla/5.0 (Linux; Android 16)", 5)).toBe(false);
});
