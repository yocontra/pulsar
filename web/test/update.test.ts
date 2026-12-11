import { describe, expect, test } from "bun:test";
import {
	sendsPending,
	setLocalSend,
	setStopping,
} from "../src/data/pending.ts";
import {
	type Activity,
	decide,
	isBusy,
	TYPING_MS,
} from "../src/data/update.ts";

const idle: Activity = {
	typedAgo: Number.POSITIVE_INFINITY,
	focusedField: false,
	unsaved: false,
	files: false,
	dialog: false,
	inFlight: false,
	dictating: false,
};

describe("web update gating", () => {
	test("isBusy, sendsPending, and decide rules", () => {
		expect(isBusy(idle, false)).toBe(false);
		expect(isBusy({ ...idle, typedAgo: TYPING_MS - 1 }, false)).toBe(true);
		expect(isBusy({ ...idle, typedAgo: TYPING_MS }, false)).toBe(false);
		expect(isBusy({ ...idle, focusedField: true }, false)).toBe(true);
		expect(isBusy({ ...idle, dialog: true }, false)).toBe(true);
		expect(isBusy({ ...idle, dictating: true }, false)).toBe(true);
		expect(
			isBusy({ ...idle, typedAgo: 0, focusedField: true, dialog: true }, true),
		).toBe(false);
		for (const k of ["unsaved", "files", "inFlight"] as const)
			expect([
				isBusy({ ...idle, [k]: true }, false),
				isBusy({ ...idle, [k]: true }, true),
			]).toEqual([true, true]);

		const send = (state: "sending" | "sent" | "failed") => ({
			state,
			retry: () => {},
			discard: () => {},
		});
		expect(sendsPending()).toBe(false);
		setLocalSend("local:a", send("sending"));
		expect(sendsPending()).toBe(true);
		setLocalSend("local:a", send("failed"));
		expect(sendsPending()).toBe(true);
		setLocalSend("local:a", send("sent"));
		expect(sendsPending()).toBe(false);
		setLocalSend("local:a", null);
		setStopping("agent-1", true);
		expect(sendsPending()).toBe(true);
		setStopping("agent-1", false);
		expect(sendsPending()).toBe(false);

		const base = { own: "aaa", served: "bbb", tried: null, busy: false };
		expect(decide(base)).toBe("reload");
		expect(decide({ ...base, busy: true })).toBe("wait");
		expect(decide({ ...base, served: "aaa" })).toBe("none");
		expect(decide({ ...base, served: undefined })).toBe("none");
		expect(decide({ ...base, own: null })).toBe("none");
		expect(decide({ ...base, tried: "bbb" })).toBe("toast");
		expect(decide({ ...base, tried: "bbb", busy: true })).toBe("toast");
		expect(decide({ ...base, tried: "bbb", served: "ccc" })).toBe("reload");
	});
});
