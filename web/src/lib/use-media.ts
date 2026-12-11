import { useEffect, useState } from "react";

/** Subscribes to a CSS media query. */
export function useMedia(query: string): boolean {
	const [on, setOn] = useState(() => matchMedia(query).matches);
	useEffect(() => {
		const mq = matchMedia(query);
		const change = () => setOn(mq.matches);
		mq.addEventListener("change", change);
		return () => mq.removeEventListener("change", change);
	}, [query]);
	return on;
}
