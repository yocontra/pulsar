import { expect, test } from "bun:test";
import {
	type ChannelLike,
	shareToken,
	type TokenShare,
} from "../web/src/api/token-share.ts";

function hub() {
	const members = new Set<ChannelLike>();
	return () => {
		const ch: ChannelLike = {
			onmessage: null,
			postMessage(message) {
				const data = structuredClone(message);
				for (const m of members)
					if (m !== ch) queueMicrotask(() => m.onmessage?.({ data }));
			},
			close() {
				members.delete(ch);
			},
		};
		members.add(ch);
		return ch;
	};
}

function tab(
	channel: ChannelLike | null,
	token: string | null = null,
	waitMs = 30,
) {
	const t = {
		token,
		adopted: 0,
		share: null as unknown as TokenShare,
		set(next: string | null) {
			const prev = t.token;
			t.token = next;
			t.share.announce(next, prev);
		},
	};
	t.share = shareToken({
		get: () => t.token,
		adopt: (x) => {
			t.token = x;
			t.adopted++;
		},
		channel,
		waitMs,
	});
	return t;
}

const tick = () => new Promise((r) => setTimeout(r, 0));

test("Prove Human token shares across tabs, keeps newer keys, ignores junk, and works without BroadcastChannel", async () => {
	const join = hub();
	const a = tab(join(), "tok-a");
	await a.share.ready;
	const b = tab(join(), null, 60_000);
	await b.share.ready;
	expect(b.token).toBe("tok-a");

	const solo = tab(hub()());
	await solo.share.ready;
	expect(solo.token).toBeNull();

	const t1 = tab(join());
	const t2 = tab(join());
	await Promise.all([t1.share.ready, t2.share.ready]);
	t1.set("tok-1");
	await tick();
	expect(t2.token).toBe("tok-1");
	t2.set(null);
	await tick();
	expect(t1.token).toBeNull();

	const oldTab = tab(join(), "old");
	const newTab = tab(join(), "new");
	await Promise.all([oldTab.share.ready, newTab.share.ready]);
	newTab.set("new");
	await tick();
	expect(oldTab.token).toBe("new");
	const other = tab(join(), "other");
	await tick();
	other.share.announce(null, "stale");
	await tick();
	expect(oldTab.token).toBe("new");

	const j4 = hub();
	const guarded = tab(j4(), "tok");
	const evil = j4();
	for (const bad of [
		{ t: "drop", token: 42 },
		{ t: "token", token: "" },
		"token",
	])
		evil.postMessage(bad);
	await tick();
	expect([guarded.token, guarded.adopted]).toEqual(["tok", 0]);

	const noBc = tab(null, "tok");
	await noBc.share.ready;
	noBc.set(null);
	expect(noBc.token).toBeNull();
});
