import "./window-shim.ts";
import { describe, expect, test } from "bun:test";
import { ApiError } from "../src/api/client.ts";
import { apiErrorText } from "../src/lib/api-error.ts";
import { confirmAction, confirmRequest } from "../src/lib/confirm.ts";
import { ago, clock, stamp, timeText } from "../src/lib/format.ts";
import { hrefFor, parseHash, registerPageName } from "../src/lib/hash.ts";

describe("apiErrorText", () => {
	const SECRET = "ECONNREFUSED 127.0.0.1:7337 at daemon.ts:42";
	const api = (kind: ApiError["kind"], status: number, code = "boom") =>
		new ApiError(kind, status, { error: { code, message: SECRET } } as never);

	test("says what failed and never prints the raw message", () => {
		const cases: unknown[] = [
			api("offline", 0),
			api("daemon-down", 502),
			api("forbidden", 403),
			api("http", 404),
			api("http", 409),
			api("http", 429),
			api("http", 500),
			api("http", 400),
			api("http", 418, "unreachable"),
			new Error(SECRET),
			new TypeError(SECRET),
			new DOMException(SECRET, "AbortError"),
			SECRET,
			{ message: SECRET },
			null,
			undefined,
		];
		for (const err of cases) {
			const text = apiErrorText(err, "load schedules");
			expect(text.startsWith("Couldn't load schedules. ")).toBe(true);
			expect(text).not.toContain("ECONNREFUSED");
			expect(text).not.toContain("boom");
			expect(text).not.toContain("undefined");
			expect(text.endsWith(".")).toBe(true);
		}
	});

	test("picks a reason from the kind of failure", () => {
		const t = (e: unknown) => apiErrorText(e, "send the message.");
		expect(t(api("offline", 0))).toBe(
			"Couldn't send the message. This device is offline.",
		);
		expect(t(api("daemon-down", 502))).toContain("cannot be reached");
		expect(t(api("forbidden", 403))).toContain("permission");
		expect(t(api("http", 401))).toContain("permission");
		expect(t(api("http", 404))).toContain("not there any more");
		expect(t(api("http", 500))).toContain("Pulsar had a problem");
		expect(t(new TypeError("Failed to fetch"))).toContain("connection");
		expect(t("x")).toBe("Couldn't send the message. Try again.");
	});
});

describe("apiErrorText: reasons the daemon wrote for the person", () => {
	const git = (code: string, message: string) =>
		new ApiError("http", 409, { error: { code, message } } as never);
	const t = (e: unknown) => apiErrorText(e, "push");

	test("shows a git refusal and a rejected push", () => {
		expect(t(git("git_refused", "Push the branch first."))).toBe(
			"Couldn't push. Push the branch first.",
		);
		expect(t(git("git_failed", "Push rejected: protected branch"))).toBe(
			"Couldn't push. Push rejected: protected branch.",
		);
	});

	test("keeps other git output and other codes out", () => {
		expect(t(git("git_failed", "fatal: unable to access /x/.git"))).toBe(
			"Couldn't push. Git did not finish the command.",
		);
		expect(t(git("boom", "Push rejected: x"))).not.toContain("rejected");
	});

	test("one line, no credentials, limited length", () => {
		const text = t(
			git(
				"git_refused",
				"Push rejected:\n https://me:ghp_abc123@github.com/a/b said no ghp_abc123",
			),
		);
		expect(text).toBe(
			"Couldn't push. Push rejected: https://github.com/a/b said no …",
		);
		const long = t(git("git_refused", "x".repeat(900)));
		expect(long.length).toBeLessThan(220);
		expect(long.endsWith("…")).toBe(true);
	});
});

describe("time format", () => {
	const now = new Date(2026, 11, 22, 15, 30).getTime();
	const MIN = 60_000;
	const HOUR = 3_600_000;

	test("clock has no leading zero on the hour", () => {
		const five = new Date(2026, 11, 22, 5, 44).getTime();
		expect(clock(five)).toBe(
			new Date(five).toLocaleTimeString([], {
				hour: "numeric",
				minute: "2-digit",
			}),
		);
		expect(clock(five)).toContain("44");
	});

	test("stamp adds the date to a time older than one day", () => {
		const recent = now - 3 * HOUR;
		const old = now - 30 * HOUR;
		const lastYear = new Date(2025, 5, 3, 9, 5).getTime();
		expect(stamp(recent, now)).toBe(clock(recent));
		expect(stamp(old, now)).toContain(clock(old));
		expect(stamp(old, now)).toContain("21");
		expect(stamp(old, now)).not.toContain("2026");
		expect(stamp(lastYear, now)).toContain("2025");
		expect(stamp(new Date(old).toISOString(), now)).toBe(stamp(old, now));
		expect([stamp(null), stamp(""), stamp("nope"), stamp(Number.NaN)]).toEqual([
			"",
			"",
			"",
			"",
		]);
	});

	test("timeText is relative for a day, then a date and time", () => {
		expect(timeText(now - 4 * MIN, "relative", now)).toBe("4 min ago");
		expect(timeText(now - 4 * MIN, "relative", now)).toBe(
			ago(now - 4 * MIN, now),
		);
		expect(timeText(now - 3 * HOUR, "relative", now)).toBe("3 h ago");
		expect(timeText(now - 30 * HOUR, "relative", now)).toBe(
			stamp(now - 30 * HOUR, now),
		);
		expect(timeText(now - 4 * MIN, "short", now)).toBe("4m");
		expect(timeText(now - 30 * HOUR, "clock", now)).toBe(
			stamp(now - 30 * HOUR, now),
		);
		expect(timeText(undefined)).toBe("");
		expect(timeText("not a date")).toBe("");
	});
});

describe("routes", () => {
	test("settings sections have a URL", () => {
		expect(parseHash("#/settings")).toEqual({ view: "settings" });
		expect(parseHash("#/settings/keys")).toEqual({
			view: "settings",
			section: "keys",
		});
		expect(hrefFor({ view: "settings", section: "x-usage-limits" })).toBe(
			"#/settings/x-usage-limits",
		);
	});

	test("the inbox opens on Updates from its link and keeps one address", () => {
		expect(parseHash("#/needs")).toEqual({ view: "needs" });
		const updates = parseHash("#/needs/updates");
		expect(updates).toEqual({ view: "needs", section: "updates" });
		expect(hrefFor(updates)).toBe("#/needs");
	});

	test("ask opens search and keeps the question", () => {
		expect(parseHash("#/ask")).toEqual({ view: "page", name: "search" });
		expect(parseHash("#/ask?q=who%20broke%20main")).toEqual({
			view: "page",
			name: "search",
			params: { q: "who broke main" },
		});
	});

	test("an unknown link is not found, not Agents home", () => {
		expect(parseHash("#/does-not-exist")).toEqual({
			view: "notfound",
			path: "does-not-exist",
		});
		const deep = parseHash("#/old/page?x=1");
		expect(deep).toEqual({ view: "notfound", path: "old/page?x=1" });
		expect(hrefFor(deep)).toBe("#/old/page?x=1");
		for (const home of ["", "#", "#/", "#/?x=1"])
			expect(parseHash(home)).toEqual({ view: "home" });
	});

	test("a page that registers later stops being not found", () => {
		expect(parseHash("#/late-page").view).toBe("notfound");
		registerPageName("late-page");
		expect(parseHash("#/late-page")).toEqual({
			view: "page",
			name: "late-page",
		});
	});
});

describe("confirmAction on desktop", () => {
	const ask = () =>
		confirmAction({
			title: "Delete schedule “Nightly sync”?",
			confirmLabel: "Delete schedule",
			destructive: true,
		});

	test("resolves true only from the confirm control", async () => {
		const yes = ask();
		expect(confirmRequest.value?.title).toContain("Nightly sync");
		expect(confirmRequest.value?.destructive).toBe(true);
		confirmRequest.value?.done(true);
		expect(await yes).toBe(true);
		expect(confirmRequest.value).toBeNull();

		const no = ask();
		confirmRequest.value?.done(false);
		expect(await no).toBe(false);
	});

	test("a second request cancels the first", async () => {
		const first = ask();
		const second = ask();
		expect(await first).toBe(false);
		confirmRequest.value?.done(true);
		expect(await second).toBe(true);
		expect(confirmRequest.value).toBeNull();
	});
});
