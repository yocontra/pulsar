/** The offer to reload into a newer build of the app. */
export type Offer =
	| { kind: "idle" }
	/** The new build downloads. `shown` is an older build still on offer. */
	| { kind: "staging"; build: string; shown: string | null }
	| { kind: "offered"; build: string }
	| { kind: "reloading"; build: string };

export type OfferEvent =
	| { type: "stage"; build: string }
	/** The download did not finish. */
	| { type: "stageFailed" }
	| { type: "offer"; build: string }
	| { type: "tap"; build: string }
	/** Unfinished work, or a hidden page: the tap used the offer up. */
	| { type: "blocked" }
	/** The daemon serves the running build again. */
	| { type: "current" };

/** The next offer, or null when the event is not allowed. */
//@ verify
//@ ensures offer.kind === "reloading" && (e.type === "stage" || e.type === "tap") ==> \result === null
//@ ensures \result !== null && \result.kind === "reloading" ==> e.type === "tap" && \result.build === e.build
//@ ensures offer.kind === "staging" && e.type === "stage" ==> \result === null
//@ ensures offer.kind === "offered" && e.type === "stage" && e.build !== offer.build ==> \result !== null && \result.kind === "staging" && \result.shown === offer.build
//@ ensures offer.kind === "offered" && (e.type === "stage" || e.type === "offer") && e.build === offer.build ==> \result === null
//@ ensures offer.kind === "staging" && e.type === "stageFailed" && offer.shown === null ==> \result !== null && \result.kind === "idle"
//@ ensures \result !== null && \result.kind === "offered" ==> e.type === "offer" || e.type === "stageFailed"
export function offerNext(offer: Offer, e: OfferEvent): Offer | null {
	const { kind } = offer;
	const shown = kind === "offered" ? offer.build : null;
	switch (e.type) {
		case "stage":
			if ((kind !== "idle" && kind !== "offered") || shown === e.build)
				return null;
			return { kind: "staging", build: e.build, shown };
		case "stageFailed":
			if (kind !== "staging") return null;
			return offer.shown
				? { kind: "offered", build: offer.shown }
				: { kind: "idle" };
		case "offer":
			return shown === e.build ? null : { kind: "offered", build: e.build };
		case "tap":
			return kind === "idle" || kind === "offered"
				? { kind: "reloading", build: e.build }
				: null;
		case "blocked":
			return kind === "reloading" ? { kind: "idle" } : null;
		case "current":
			return kind === "offered" ? { kind: "idle" } : null;
	}
}
