import { useEffect, useState } from "react";
import { recoverChunk } from "../lib/lazy.tsx";
import { reportLoad } from "../lib/load-report.ts";
import { prefetch } from "../lib/prefetch.ts";
import { withLazyIonCss } from "./ionCss.ts";

export type LazyIonic = typeof import("./ionic-lazy.tsx");

let mod: LazyIonic | null = null;
let loading: Promise<LazyIonic> | null = null;

export function loadIonicLazy(): Promise<LazyIonic> {
	loading ??= withLazyIonCss(() => import("./ionic-lazy.tsx"))().then(
		(m) => {
			mod = m;
			return m;
		},
		(err: unknown) => {
			loading = null;
			throw err;
		},
	);
	return loading;
}

export const ionicLazy = () => mod;

export function prefetchIonicLazy() {
	prefetch([loadIonicLazy]);
}

export function useIonicLazy(): LazyIonic | null {
	const [m, setM] = useState(mod);
	useEffect(() => {
		if (m) return;
		let live = true;
		loadIonicLazy().then(
			(x) => live && setM(x),
			(err: unknown) => {
				void reportLoad("ionic", err);
				if (live) void recoverChunk(err);
			},
		);
		return () => {
			live = false;
		};
	}, []);
	return m;
}
