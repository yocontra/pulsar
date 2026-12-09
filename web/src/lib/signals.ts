import { type FC, useLayoutEffect, useReducer, useRef } from "react";

/**
 * A tiny signals store for React (the app used @preact/signals before).
 * `signal.value` reads are tracked while an `observer` component renders,
 * and the component re-renders when any signal it read changes.
 */
type Listener = () => void;

interface Source {
	readonly version: number;
	subscribe(fn: Listener): () => void;
}

interface Readable<T> {
	readonly value: T;
	peek(): T;
}

let tracking: Set<Source> | null = null;
let batchDepth = 0;
const batchedListeners = new Set<Listener>();

function notify(listeners: Set<Listener>) {
	if (batchDepth > 0) {
		for (const l of listeners) batchedListeners.add(l);
		return;
	}
	for (const l of [...listeners]) l();
}

/** Batch multiple signal writes so listeners/observers flush once at the end. */
export function batch<T>(fn: () => T): T {
	batchDepth++;
	try {
		return fn();
	} finally {
		batchDepth--;
		if (batchDepth === 0 && batchedListeners.size > 0) {
			const list = [...batchedListeners];
			batchedListeners.clear();
			for (const l of list) l();
		}
	}
}

export class Signal<T> implements Readable<T>, Source {
	private v: T;
	private ver = 0;
	private listeners = new Set<Listener>();
	constructor(v: T) {
		this.v = v;
	}
	get version(): number {
		return this.ver;
	}
	get value(): T {
		tracking?.add(this);
		return this.v;
	}
	set value(next: T) {
		if (Object.is(next, this.v)) return;
		this.v = next;
		this.ver++;
		notify(this.listeners);
	}
	peek(): T {
		return this.v;
	}
	subscribe(fn: Listener): () => void {
		this.listeners.add(fn);
		return () => this.listeners.delete(fn);
	}
}

export function signal<T>(v: T): Signal<T> {
	return new Signal(v);
}

export function computed<T>(fn: () => T): Readable<T> {
	let cached!: T;
	let dirty = true;
	let ver = 0;
	let deps: Array<[Source, number]> = [];
	let unsubs: Listener[] = [];
	const ls = new Set<Listener>();
	const onDep = () => {
		dirty = true;
		ver++;
		notify(ls);
	};
	const clear = () => {
		for (const u of unsubs) u();
		unsubs = [];
	};
	const stale = () => dirty || deps.some(([d, v]) => d.version !== v);
	const evalFn = () => {
		if (!stale()) return cached;
		const nextDeps = new Set<Source>();
		const prev = tracking;
		tracking = nextDeps;
		try {
			const next = fn();
			if (!Object.is(cached, next)) {
				ver++;
				cached = next;
			}
			dirty = false;
			deps = [...nextDeps].map((d) => [d, d.version]);
		} finally {
			tracking = prev;
		}
		if (ls.size) {
			clear();
			unsubs = deps.map(([d]) => d.subscribe(onDep));
		}
		return cached;
	};
	return {
		get version() {
			if (stale()) evalFn();
			return ver;
		},
		get value() {
			tracking?.add(this as unknown as Source);
			return evalFn();
		},
		peek: evalFn,
		subscribe(fn: Listener) {
			ls.add(fn);
			if (ls.size === 1) {
				if (stale()) evalFn();
				else {
					clear();
					unsubs = deps.map(([d]) => d.subscribe(onDep));
				}
			}
			return () => {
				ls.delete(fn);
				if (!ls.size) {
					clear();
					dirty = true;
				}
			};
		},
	} as Readable<T> & Source;
}

function track<T>(fn: () => T): { result: T; deps: Set<Source> } {
	const prev = tracking;
	const deps = new Set<Source>();
	tracking = deps;
	try {
		return { result: fn(), deps };
	} finally {
		tracking = prev;
	}
}

/** Run `fn` now and again (batched in a microtask) whenever a signal it read changes. */
export function effect(fn: () => void): () => void {
	let unsubs: (() => void)[] = [];
	let queued = false;
	let disposed = false;
	const run = () => {
		queued = false;
		if (disposed) return;
		for (const u of unsubs) u();
		const { deps } = track(fn);
		unsubs = [...deps].map((d) =>
			d.subscribe(() => {
				if (queued) return;
				queued = true;
				queueMicrotask(run);
			}),
		);
	};
	run();
	return () => {
		disposed = true;
		for (const u of unsubs) u();
	};
}

/** Re-render a component when the signals it read during render change. */
export function observer<P extends object>(
	Component: (props: P) => React.ReactNode,
): FC<P> {
	function Observed(props: P) {
		const [, force] = useReducer((x: number) => x + 1, 0);
		const { result, deps } = track(() => Component(props));
		const versions = new Map<Source, number>();
		for (const d of deps) versions.set(d, d.version);
		const subsRef = useRef<Map<Source, () => void>>(new Map());
		useLayoutEffect(() => {
			const cur = subsRef.current;
			for (const [dep, unsub] of cur) {
				if (!deps.has(dep)) {
					unsub();
					cur.delete(dep);
				}
			}
			for (const dep of deps) {
				if (!cur.has(dep)) {
					cur.set(dep, dep.subscribe(force));
				}
			}
			for (const [dep, ver] of versions) {
				if (dep.version !== ver) {
					force();
					break;
				}
			}
		});
		useLayoutEffect(() => {
			const cur = subsRef.current;
			return () => {
				for (const unsub of cur.values()) unsub();
				cur.clear();
			};
		}, []);
		return result;
	}
	Observed.displayName = Component.name || "Observed";
	return Observed;
}
