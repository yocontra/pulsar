import { useEffect } from "react";
import { signal } from "../base/signals.ts";

export const inFlight = signal(0);

export function useInFlight(active: boolean) {
	useEffect(() => {
		if (!active) return;
		inFlight.value++;
		return () => {
			inFlight.value--;
		};
	}, [active]);
}
