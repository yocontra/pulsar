import type {
	HostedWrite,
	HostedWriteReceipt,
} from "../../../../src/hosted/wire.ts";

type Rejected = Extract<HostedWriteReceipt, { state: "rejected" }>;
type Accepted = Extract<HostedWriteReceipt, { state: "accepted" }>;

/** The request that left this page. Its nonce finds the receipt later. */
export interface HostedSubmission {
	machine: string;
	params: HostedWrite;
}

type Draft = { kind: "draft"; rejected?: Rejected };
type Missing = { kind: "missing"; submission: HostedSubmission };
type Unknown = {
	kind: "unknown";
	submission: HostedSubmission;
	/** The machine answered, but it does not know the result either. */
	answered: boolean;
};

export type HostedActionState =
	| Draft
	/** The person proves who they are. Nothing left this page yet. */
	| { kind: "starting"; from: Draft | Missing }
	| { kind: "sending"; submission: HostedSubmission }
	/** Sent, but the result is not known. Only a status check is safe. */
	| Unknown
	| { kind: "checking"; from: Unknown }
	/** The machine has no record of the request, so it can go out again. */
	| Missing
	| { kind: "accepted"; receipt: Accepted };

export type HostedActionEvent =
	| { type: "submit" }
	| { type: "posted"; submission: HostedSubmission }
	| { type: "receipt"; receipt: HostedWriteReceipt }
	/** The machine refused the request before it reached the provider. */
	| { type: "refused" }
	/** No answer. */
	| { type: "failed" }
	/** The person did not prove who they are, so the machine did nothing. */
	| { type: "cancelled" }
	| { type: "again" };

/** The next state, or null when the event is not allowed. */
export function nextHostedAction(
	state: HostedActionState,
	event: HostedActionEvent,
): HostedActionState | null {
	switch (event.type) {
		case "submit":
			if (state.kind === "draft" || state.kind === "missing")
				return { kind: "starting", from: state };
			return state.kind === "unknown"
				? { kind: "checking", from: state }
				: null;
		case "posted":
			// A request can go out twice: the machine can ask for a new proof.
			return state.kind === "starting" || state.kind === "sending"
				? { kind: "sending", submission: event.submission }
				: null;
		case "receipt": {
			if (state.kind !== "sending" && state.kind !== "checking") return null;
			const { submission } = state.kind === "sending" ? state : state.from;
			switch (event.receipt.state) {
				case "accepted":
					return { kind: "accepted", receipt: event.receipt };
				case "rejected":
					return { kind: "draft", rejected: event.receipt };
				case "not-found":
					return { kind: "missing", submission };
				case "unknown":
					return { kind: "unknown", submission, answered: true };
			}
			break;
		}
		case "refused":
			return state.kind === "sending" ? { kind: "draft" } : null;
		case "failed":
		case "cancelled":
			if (state.kind === "starting" || state.kind === "checking")
				return state.from;
			if (state.kind !== "sending") return null;
			// The machine can ask for a new proof after the request went out.
			return event.type === "failed"
				? { kind: "unknown", submission: state.submission, answered: false }
				: { kind: "draft" };
		case "again":
			return state.kind === "accepted" ? { kind: "draft" } : null;
	}
}

export function isBusy(state: HostedActionState): boolean {
	return (
		state.kind === "starting" ||
		state.kind === "sending" ||
		state.kind === "checking"
	);
}

/** What the page shows below a request that is busy. */
export function settled(
	state: HostedActionState,
): Exclude<HostedActionState, { from: unknown }> {
	return state.kind === "starting" || state.kind === "checking"
		? state.from
		: state;
}

export function submissionOf(
	state: HostedActionState,
): HostedSubmission | undefined {
	const at = settled(state);
	return "submission" in at ? at.submission : undefined;
}

/** The button reads the status and does not send the task. */
export function isCheck(state: HostedActionState): boolean {
	return state.kind === "unknown" || state.kind === "checking";
}
