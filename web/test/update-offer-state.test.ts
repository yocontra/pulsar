import { expect, test } from "bun:test";
import {
	type Offer,
	type OfferEvent,
	offerNext,
} from "../src/data/update-offer.ts";

const none: Offer = { kind: "idle" };
const staging: Offer = { kind: "staging", build: "b", shown: null };
const stagingOver: Offer = { kind: "staging", build: "b", shown: "a" };
const offeredA: Offer = { kind: "offered", build: "a" };
const offered: Offer = { kind: "offered", build: "b" };
const reloading: Offer = { kind: "reloading", build: "b" };

const from = [none, staging, stagingOver, offeredA, offered, reloading];
const table: [OfferEvent, (Offer | null)[]][] = [
	[
		{ type: "stage", build: "b" },
		[staging, null, null, stagingOver, null, null],
	],
	[{ type: "stageFailed" }, [null, none, offeredA, null, null, null]],
	[
		{ type: "offer", build: "b" },
		[offered, offered, offered, offered, null, offered],
	],
	[
		{ type: "tap", build: "b" },
		[reloading, null, null, reloading, reloading, null],
	],
	[{ type: "blocked" }, [null, null, null, null, null, none]],
	[{ type: "current" }, [null, null, null, none, none, null]],
];

for (const [event, next] of table)
	test(`the update offer on ${event.type}`, () => {
		expect(from.map((offer) => offerNext(offer, event))).toEqual(next);
	});
