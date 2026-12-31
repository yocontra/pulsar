import type { Approval, ApprovalDecision } from "../api/types.ts";

/** Your answer on one approval or question card. */
export type AnswerState =
	| { kind: "idle" }
	/** The last try did not send an answer. */
	| { kind: "failed"; error: string }
	/** The machine of this prompt must know this device first. */
	| { kind: "elsewhere" }
	/** An answer is on its way. The decision is only for the label. */
	| { kind: "prove"; decision: ApprovalDecision }
	| { kind: "sign"; decision: ApprovalDecision }
	| { kind: "send"; decision: ApprovalDecision }
	/** The prompt has an outcome, from this card or from somewhere else. */
	| { kind: "answered"; text: string; state: Approval["state"] };

export type AnswerStep = "prove" | "sign" | "send";

export type AnswerEvent =
	| { type: "answer"; decision: ApprovalDecision }
	| { type: "step"; step: AnswerStep }
	/** The person proved who they are, so the same answer goes out again. */
	| { type: "proved" }
	| { type: "failed"; error: string }
	| { type: "elsewhere" }
	| { type: "outcome"; text: string; state: Approval["state"] };

/** The next state, or null when the event is not allowed. */
export function nextAnswer(
	state: AnswerState,
	event: AnswerEvent,
): AnswerState | null {
	if (event.type === "outcome")
		return { kind: "answered", text: event.text, state: event.state };
	switch (state.kind) {
		case "idle":
		case "failed":
		case "elsewhere":
			return event.type === "answer"
				? { kind: "send", decision: event.decision }
				: null;
		case "prove":
		case "sign":
		case "send":
			switch (event.type) {
				case "answer":
					return null;
				case "step":
					return { ...state, kind: event.step };
				case "proved":
					return state.kind === "prove" ? { ...state, kind: "send" } : null;
				case "failed":
					return { kind: "failed", error: event.error };
				case "elsewhere":
					return { kind: "elsewhere" };
			}
			break;
		case "answered":
			return null;
	}
}

//@ verify
//@ type \result string
//@ ensures \result === "idle" <==> state.kind !== "prove" && state.kind !== "sign" && state.kind !== "send"
export function answerStep(state: AnswerState): AnswerStep | "idle" {
	return state.kind === "prove" ||
		state.kind === "sign" ||
		state.kind === "send"
		? state.kind
		: "idle";
}

/** The time ran out before anybody answered, and no answer is on its way. */
//@ verify
//@ ensures state.kind === "prove" || state.kind === "sign" || state.kind === "send" || state.kind === "answered" ==> !\result
//@ ensures secondsLeft > 0 ==> !\result
export function isExpired(state: AnswerState, secondsLeft: number): boolean {
	return (
		secondsLeft === 0 &&
		state.kind !== "answered" &&
		answerStep(state) === "idle"
	);
}
