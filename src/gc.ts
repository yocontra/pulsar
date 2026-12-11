type Collector = (reduce: boolean, sync: boolean) => void;
let collector: Collector | null | undefined;

function getCollector(): Collector | null {
	if (collector !== undefined) return collector;
	collector = null;
	try {
		const bun = (globalThis as { Bun?: { gc(sync: boolean): void } }).Bun;
		if (bun) collector = (_reduce, sync) => bun.gc(sync);
		else {
			const v8 = process.getBuiltinModule(
				"node:v8",
			) as typeof import("node:v8");
			const vm = process.getBuiltinModule(
				"node:vm",
			) as typeof import("node:vm");
			v8.setFlagsFromString("--expose-gc");
			const gc = vm.runInNewContext("gc") as (o?: unknown) => void;
			v8.setFlagsFromString("--no-expose-gc");
			collector = (reduce, sync) =>
				gc({
					type: "major",
					execution: sync ? "sync" : "async",
					...(reduce ? { flavor: "last-resort" } : {}),
				});
		}
	} catch {}
	return collector;
}

export function fullGc(reduce = false, sync = true) {
	try {
		getCollector()?.(reduce, sync);
	} catch {
		collector = null;
	}
}

export function idleCompactor(quietMs: number): () => void {
	let timer: NodeJS.Timeout | null = null;
	const run = () => {
		timer = null;
		fullGc(true);
	};
	return () => {
		if (timer) timer.refresh();
		else timer = setTimeout(run, quietMs).unref();
	};
}
