import { useEffect, useState } from "react";
import type { Approval } from "../api/types.ts";
import { proven } from "../prove/state.ts";

export function useAsksFaceId(ap: Pick<Approval, "requestId">): boolean {
	const [isProven, setProven] = useState(proven.peek());
	useEffect(() => proven.subscribe(() => setProven(proven.peek())), []);
	return ap.requestId.includes("/") || !isProven;
}

export const faceIdLabel = (label: string, asks: boolean) =>
	asks ? `${label} · Face ID` : label;
