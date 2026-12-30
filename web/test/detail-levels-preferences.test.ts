import { afterEach, beforeEach, describe, expect, mock, test } from "bun:test";
import { createElement, type ReactNode } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import type { TranscriptEvent } from "../src/api/types.ts";
import {
	DETAIL_LEVEL_META,
	detailLevel,
	loadPreference,
	normalizeDetailLevel,
	resetPreferencesForTest,
	savePreference,
	setDetailLevel,
	syncPreferencesFromServer,
	TRANSCRIPT_DETAIL_LEVEL_KEY,
} from "../src/lib/preferences.ts";

mock.module("../src/render/message.tsx", () => ({
	MessageResponse: ({ children }: { children?: ReactNode }) =>
		createElement("div", { className: "md" }, children),
}));
const { Transcript } = await import("../src/session/Transcript.tsx");

function makeEvents(): TranscriptEvent[] {
	const base = 1_700_000_000_000;
	return [
		{
			id: "u1",
			ts: base,
			role: "user",
			kind: "text",
			text: "Check the repo",
		},
		{
			id: "th1",
			ts: base + 100,
			role: "assistant",
			kind: "thinking",
			text: "Let me inspect three files carefully.",
		},
		{
			id: "tc1",
			ts: base + 200,
			role: "assistant",
			kind: "tool_call",
			text: "",
			tool: { name: "Read", callId: "c1", input: { file_path: "a.ts" } },
		},
		{
			id: "tr1",
			ts: base + 300,
			role: "assistant",
			kind: "tool_result",
			text: "content of a.ts",
			tool: { name: "Read", callId: "c1", done: true },
		},
		{
			id: "tc2",
			ts: base + 400,
			role: "assistant",
			kind: "tool_call",
			text: "",
			tool: { name: "Read", callId: "c2", input: { file_path: "b.ts" } },
		},
		{
			id: "tr2",
			ts: base + 500,
			role: "assistant",
			kind: "tool_result",
			text: "content of b.ts",
			tool: { name: "Read", callId: "c2", done: true },
		},
		{
			id: "tc3",
			ts: base + 600,
			role: "assistant",
			kind: "tool_call",
			text: "",
			tool: { name: "Read", callId: "c3", input: { file_path: "c.ts" } },
		},
		{
			id: "tr3",
			ts: base + 700,
			role: "assistant",
			kind: "tool_result",
			text: "content of c.ts",
			tool: { name: "Read", callId: "c3", done: true },
		},
		{
			id: "a1",
			ts: base + 2000,
			role: "assistant",
			kind: "text",
			text: "All three files look good.",
		},
	];
}

describe("preferences and transcript detail levels", () => {
	let prevStorage: PropertyDescriptor | undefined;
	let mem: Map<string, string>;

	beforeEach(() => {
		prevStorage = Object.getOwnPropertyDescriptor(globalThis, "localStorage");
		mem = new Map<string, string>();
		Object.defineProperty(globalThis, "localStorage", {
			value: {
				getItem: (k: string) => mem.get(k) ?? null,
				setItem: (k: string, v: string) => void mem.set(k, v),
				removeItem: (k: string) => void mem.delete(k),
				clear: () => void mem.clear(),
			},
			configurable: true,
		});
		resetPreferencesForTest();
	});

	afterEach(() => {
		resetPreferencesForTest();
		if (prevStorage)
			Object.defineProperty(globalThis, "localStorage", prevStorage);
		else delete (globalThis as { localStorage?: unknown }).localStorage;
	});

	test("normalizes detail level values to 1..4 with default 2", () => {
		expect(DETAIL_LEVEL_META.map((m) => m.level)).toEqual([1, 2, 3, 4]);
		expect(normalizeDetailLevel(1)).toBe(1);
		expect(normalizeDetailLevel("3")).toBe(3);
		expect(normalizeDetailLevel(4)).toBe(4);
		expect(normalizeDetailLevel(0)).toBe(2);
		expect(normalizeDetailLevel(99)).toBe(2);
		expect(normalizeDetailLevel("bogus")).toBe(2);
	});

	test("persists preferences to /api/v1/preferences with localStorage fallback", async () => {
		const server = new Map<string, unknown>();
		const onlineFetch = (async (url: string, init?: RequestInit) => {
			const match = /\/api\/v1\/preferences\/([^?]+)/.exec(url);
			if (match) {
				const key = decodeURIComponent(match[1]!);
				if (init?.method === "PUT") {
					const body = JSON.parse(String(init.body ?? "{}"));
					server.set(key, body.value);
					return new Response(JSON.stringify({ key, value: body.value }));
				}
				if (server.has(key)) {
					return new Response(JSON.stringify({ key, value: server.get(key) }));
				}
				return new Response("not found", { status: 404 });
			}
			return new Response(
				JSON.stringify({ preferences: Object.fromEntries(server.entries()) }),
			);
		}) as unknown as typeof fetch;

		const ok = await savePreference(TRANSCRIPT_DETAIL_LEVEL_KEY, 4, {
			fetcher: onlineFetch,
		});
		expect(ok).toBe(true);
		expect(server.get(TRANSCRIPT_DETAIL_LEVEL_KEY)).toBe(4);

		// Offline fallback reads localStorage.
		const offlineFetch = (async () => {
			throw new Error("offline");
		}) as unknown as typeof fetch;
		expect(
			await loadPreference(TRANSCRIPT_DETAIL_LEVEL_KEY, 2, {
				fetcher: offlineFetch,
			}),
		).toBe(4);

		// Server sync updates reactive signal.
		server.set(TRANSCRIPT_DETAIL_LEVEL_KEY, 1);
		await syncPreferencesFromServer({ fetcher: onlineFetch });
		expect(detailLevel.value).toBe(1);

		setDetailLevel(3, { persist: false });
		expect(detailLevel.value).toBe(3);
	});

	test("renders transcript deterministically across detail levels 1–4", () => {
		const events = makeEvents();
		const renderLevel = (level: 1 | 2 | 3 | 4) =>
			renderToStaticMarkup(
				createElement(Transcript, {
					events,
					variant: "desktop",
					agent: { id: "a1", name: "Agent", harness: "claude", state: "idle" },
					detailLevel: level,
				}),
			);

		const html1 = renderLevel(1);
		const html2 = renderLevel(2);
		const html3 = renderLevel(3);
		const html4 = renderLevel(4);

		// Level 1 keeps answers and hides routine tool/thinking summaries.
		expect(html1).toContain("All three files look good.");
		expect(html1).toContain("steps hidden");
		expect(html1).not.toContain("ds-work-group");

		// Level 2 keeps compact grouped summary.
		expect(html2).toContain("All three files look good.");
		expect(html2).toContain("ds-work-group");
		expect(html2).toContain("3 actions");

		// Level 3 renders ungrouped collapsible thinking and tools (not expanded by default).
		expect(html3).toContain("All three files look good.");
		expect(html3).not.toContain("ds-work-group");
		expect(html3).toContain("ds-reason");
		expect(html3).toContain('aria-expanded="false"');

		// Level 4 expands thinking and tool cards inline.
		expect(html4).toContain("All three files look good.");
		expect(html4).not.toContain("ds-work-group");
		expect(html4).toContain("Let me inspect three files carefully.");
		expect(html4).toContain('class="ev tool ds-tool k-read is-done"');
		expect(html4).toContain('aria-expanded="true"');
		expect(html4).toContain('data-state="open"');
	});
});
