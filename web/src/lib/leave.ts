import type { Route } from "./hash.ts";
import type { SplitState } from "./split-state.ts";

/** Text on a page that is not saved. It is lost when that page goes away. */
export interface UnsavedText {
	name: string;
	/** True when the page stays after the app shows these pages. */
	staysIn(pages: Route[]): boolean;
	/** True when the page stays after this change of the split panes. */
	staysInPanes(now: SplitState, next: SplitState): boolean;
	/** Asks if all of this text may go. */
	ask(lost: UnsavedText[]): Promise<boolean>;
}

const held = new Set<UnsavedText>();
const warn = (e: Event) => e.preventDefault();

/** Asks before the page of this text goes away. Call the result to stop. */
export function holdText(text: UnsavedText): () => void {
	if (!held.size) globalThis.addEventListener?.("beforeunload", warn);
	held.add(text);
	return () => release([text]);
}

function release(texts: UnsavedText[]) {
	for (const t of texts) held.delete(t);
	if (!held.size) globalThis.removeEventListener?.("beforeunload", warn);
}

type Stays = (text: UnsavedText) => boolean;
const lostBy = (stays: Stays) => [...held].filter((t) => !stays(t));

export const losesText = (stays: Stays) => lostBy(stays).length > 0;

/** Runs `go` now, or when the person agrees to lose the text. */
export function leaving(stays: Stays, go: () => void): void {
	const lost = lostBy(stays);
	const first = lost[0];
	if (!first) {
		go();
		return;
	}
	void first.ask(lost).then((ok) => {
		if (!ok) return;
		release(lost);
		go();
	});
}
