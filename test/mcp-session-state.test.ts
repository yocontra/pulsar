import { expect, test } from "bun:test";
import {
	nextSessionLink,
	type SessionLink,
	type SessionLinkEvent,
} from "../src/mcp-session-state.ts";

const NOW = 1_000_000;
const EVENTS = {
	connect: { type: "connect", now: NOW },
	greeted: { type: "greeted" },
	refused: { type: "refused", now: NOW },
	failed: { type: "failed" },
	dropped: { type: "dropped" },
	close: { type: "close" },
} satisfies Record<string, SessionLinkEvent>;
type Row = Record<keyof typeof EVENTS, SessionLink | null>;

const online: SessionLink = { at: "online" };
const closed: SessionLink = { at: "closed" };
const first: SessionLink = {
	at: "connecting",
	retry: 0,
	refusal: 0,
	dropped: false,
};
const waiting = (delay: number): SessionLink => ({ at: "waiting", delay });
const refused = (delay: number, until = NOW + delay): SessionLink => ({
	at: "refused",
	until,
	delay,
});
const open: Row = {
	connect: null,
	greeted: online,
	refused: null,
	failed: null,
	dropped: null,
	close: closed,
};

const TABLE: [SessionLink, Row][] = [
	[{ at: "offline" }, { ...open, connect: first, dropped: waiting(250) }],
	[online, { ...open, connect: first, dropped: waiting(250) }],
	[waiting(500), { ...open, connect: { ...first, retry: 500 } }],
	[refused(1000, NOW + 1), open],
	[refused(1000, NOW), { ...open, connect: { ...first, refusal: 1000 } }],
	[
		first,
		{
			...open,
			refused: refused(1000),
			failed: { at: "offline" },
			dropped: { ...first, dropped: true },
		},
	],
	[
		{ ...first, dropped: true },
		{
			...open,
			refused: refused(1000),
			failed: waiting(250),
			dropped: { ...first, dropped: true },
		},
	],
	[
		{ ...first, retry: 500 },
		{
			...open,
			refused: refused(1000),
			failed: waiting(1000),
			dropped: { ...first, retry: 500, dropped: true },
		},
	],
	[
		{ ...first, retry: 8000 },
		{
			...open,
			refused: refused(1000),
			failed: waiting(10_000),
			dropped: { ...first, retry: 8000, dropped: true },
		},
	],
	[
		{ ...first, refusal: 40_000 },
		{
			...open,
			refused: refused(60_000),
			failed: refused(40_000, 0),
			dropped: { ...first, refusal: 40_000, dropped: true },
		},
	],
	[
		closed,
		{
			connect: null,
			greeted: null,
			refused: null,
			failed: null,
			dropped: null,
			close: null,
		},
	],
];

test("an MCP session connects, waits, and backs off after a refusal", () => {
	for (const [from, row] of TABLE)
		for (const [name, event] of Object.entries(EVENTS))
			expect([from, name, nextSessionLink(from, event)]).toEqual([
				from,
				name,
				row[name as keyof Row],
			]);
});
