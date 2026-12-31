/** The delivery receipt of one prompt that was sent to Kimi. */
export type PromptReceipt =
	/** `steer` means that the prompt must join a turn that already runs. */
	| { at: "submitted"; steer: boolean }
	/** Kimi shows the prompt in a turn that still runs. */
	| { at: "placed" }
	| { at: "completed" }
	/** A steering prompt landed in a different turn. */
	| { at: "misplaced" }
	| { at: "failed" };

export type PromptReceiptEvent =
	/** Kimi shows the prompt. `ended` tells whether its turn is over. */
	| { type: "seen"; sameTurn: boolean; ended: boolean }
	/** Kimi did not show the prompt in time. */
	| { type: "expired" }
	/** The owner closed, or Kimi cannot be read. */
	| { type: "failed" };

//@ verify
function afterSubmit(
	steer: boolean,
	event: PromptReceiptEvent,
): PromptReceipt | null {
	switch (event.type) {
		case "seen":
			if (steer)
				return event.sameTurn ? { at: "completed" } : { at: "misplaced" };
			return event.ended ? { at: "completed" } : { at: "placed" };
		case "expired":
		case "failed":
			return { at: "failed" };
	}
}

//@ verify
function afterPlacement(event: PromptReceiptEvent): PromptReceipt | null {
	switch (event.type) {
		case "seen":
			return event.ended ? { at: "completed" } : null;
		case "expired":
			return null;
		case "failed":
			return { at: "failed" };
	}
}

/** The next state, or null when the event changes nothing. */
//@ verify
//@ ensures receipt.at === "completed" || receipt.at === "misplaced" || receipt.at === "failed" ==> \result === null
//@ ensures \result !== null ==> \result.at !== "submitted"
//@ ensures \result !== null && \result.at === "completed" ==> event.type === "seen"
//@ ensures receipt.at === "submitted" && receipt.steer && event.type === "seen" && !event.sameTurn ==> \result !== null && \result.at === "misplaced"
//@ ensures \result !== null && \result.at === "misplaced" ==> receipt.at === "submitted" && receipt.steer
//@ ensures receipt.at === "placed" && event.type === "expired" ==> \result === null
export function nextPromptReceipt(
	receipt: PromptReceipt,
	event: PromptReceiptEvent,
): PromptReceipt | null {
	switch (receipt.at) {
		case "submitted":
			return afterSubmit(receipt.steer, event);
		case "placed":
			return afterPlacement(event);
		case "completed":
		case "misplaced":
		case "failed":
			return null;
	}
}
