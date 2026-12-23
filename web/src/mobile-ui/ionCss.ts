import { reportLoad } from "../lib/load-report.ts";
import { mode } from "./platform.ts";

type Registry = { default: Record<string, string> };
type IonCssGlobal = {
	__pulsarIonCss?: Record<string, string>;
	__pulsarIonMiss?: (key: string) => string;
};

const g = globalThis as IonCssGlobal;
g.__pulsarIonMiss = (key) => {
	console.error(`Ionic styles for ${key} were read before they loaded`);
	return "";
};

const add = (m: Registry) => {
	g.__pulsarIonCss = Object.assign(g.__pulsarIonCss ?? {}, m.default);
};

let eager: Promise<void> | null = null;
let lazy: Promise<void> | null = null;

export function loadEagerIonCss(): Promise<void> {
	eager ??= (
		mode === "md"
			? import("virtual:ionic-css/md-eager")
			: import("virtual:ionic-css/ios-eager")
	).then(add, (err: unknown) => {
		eager = null;
		void reportLoad("ionic", err);
		throw err;
	});
	return eager;
}

export function loadLazyIonCss(): Promise<void> {
	lazy ??= (
		mode === "md"
			? import("virtual:ionic-css/md-lazy")
			: import("virtual:ionic-css/ios-lazy")
	).then(add, (err: unknown) => {
		lazy = null;
		void reportLoad("ionic", err);
		throw err;
	});
	return lazy;
}

export const withLazyIonCss =
	<T>(load: () => Promise<T>) =>
	(): Promise<T> =>
		Promise.all([load(), loadLazyIonCss()]).then(([m]) => m);
