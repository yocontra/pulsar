import { useEffect, useState } from "react";
import { proven } from "../api/prove-state.ts";
import type { Approval } from "../api/types.ts";

export function useAsksFaceId(ap: Pick<Approval, "requestId">): boolean {
	const [isProven, setProven] = useState(proven.peek());
	useEffect(() => proven.subscribe(() => setProven(proven.peek())), []);
	return ap.requestId.includes("/") || !isProven;
}

export type VerifyName = "Face ID" | "Touch ID" | "passkey";

/** The name of the verification step on this device (not on this shell: a
 *  narrow desktop window and an Android phone have no Face ID). */
export function verifyName(
	nav:
		| Pick<Navigator, "userAgent" | "platform" | "maxTouchPoints">
		| undefined = globalThis.navigator,
): VerifyName {
	const ua = nav?.userAgent ?? "";
	const platform = nav?.platform ?? "";
	if (/iPhone|iPad|iPod/.test(ua)) return "Face ID";
	if (/Mac/.test(platform || ua))
		// An iPad that asks for the desktop site reports a Mac with touch.
		return (nav?.maxTouchPoints ?? 0) > 1 ? "Face ID" : "Touch ID";
	return "passkey";
}

/** "Confirm with Face ID" / "Confirm with Touch ID" / "Confirm with your passkey". */
export function confirmWithLabel(name: VerifyName = verifyName()): string {
	return `Confirm with ${name === "passkey" ? "your passkey" : name}`;
}

export const faceIdLabel = (label: string, asks: boolean) =>
	asks ? `${label} · ${verifyName()}` : label;
