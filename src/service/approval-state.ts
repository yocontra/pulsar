import type { ApprovalState } from "../http/wire.ts";

/** What can happen while the approval waits for an answer. */
export type PendingApprovalEvent =
	/** `viaProvider`: the harness provider must confirm that it took the answer. */
	| { type: "answer"; allowed: boolean; viaProvider: boolean }
	| { type: "answered-locally" }
	| { type: "expire" };

/** What can happen after an answer went to the harness provider. */
export type ProviderApprovalEvent =
	| { type: "provider-confirmed"; allowed: boolean }
	| { type: "provider-unconfirmed" };

export type ApprovalEvent = PendingApprovalEvent | ProviderApprovalEvent;

/** The next state of an approval, or null when the event is not allowed. */
//@ verify
//@ ensures state !== "pending" && state !== "awaiting-provider" ==> \result === null
//@ ensures \result !== "pending"
//@ ensures \result === "allowed" ==> (event.type === "answer" && event.allowed && !event.viaProvider) || (event.type === "provider-confirmed" && event.allowed)
//@ ensures state === "pending" && event.type === "answer" && event.viaProvider ==> \result === "awaiting-provider"
//@ ensures state === "awaiting-provider" && (event.type === "answer" || event.type === "answered-locally" || event.type === "expire") ==> \result === null
//@ ensures state === "awaiting-provider" && \result === "allowed" ==> event.type === "provider-confirmed"
export function approvalTransition(
	state: ApprovalState,
	event: ApprovalEvent,
): ApprovalState | null {
	switch (state) {
		case "pending":
			switch (event.type) {
				case "answer":
					if (event.viaProvider) return "awaiting-provider";
					return event.allowed ? "allowed" : "denied";
				case "answered-locally":
					return "answered-locally";
				case "expire":
					return "expired";
				case "provider-confirmed":
				case "provider-unconfirmed":
					return null;
			}
			break;
		case "awaiting-provider":
			switch (event.type) {
				case "provider-confirmed":
					return event.allowed ? "allowed" : "denied";
				case "provider-unconfirmed":
					return "provider-unconfirmed";
				case "answer":
				case "answered-locally":
				case "expire":
					return null;
			}
			break;
		case "allowed":
		case "denied":
		case "expired":
		case "answered-locally":
		case "provider-unconfirmed":
			return null;
	}
}
