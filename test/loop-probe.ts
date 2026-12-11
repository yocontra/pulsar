const threadCpuMs = (since?: NodeJS.CpuUsage) => {
	const u = process.threadCpuUsage(since);
	return (u.user + u.system) / 1000;
};

export async function longestLoopBlock(
	fn: () => Promise<void>,
): Promise<{ cpuMs: number; wallMs: number }> {
	let cpuMs = 0;
	let wallMs = 0;
	let lastCpu = process.threadCpuUsage();
	let lastWall = performance.now();
	const mark = () => {
		cpuMs = Math.max(cpuMs, threadCpuMs(lastCpu));
		wallMs = Math.max(wallMs, performance.now() - lastWall);
		lastCpu = process.threadCpuUsage();
		lastWall = performance.now();
	};
	const probe = setInterval(mark, 5);
	try {
		await fn();
		mark();
	} finally {
		clearInterval(probe);
	}
	return { cpuMs, wallMs };
}

export function burnCpu(ms: number) {
	const start = process.threadCpuUsage();
	while (threadCpuMs(start) < ms) {}
}

export function cpuMsOf(fn: () => unknown) {
	const start = process.threadCpuUsage();
	fn();
	return threadCpuMs(start);
}

export async function until(
	cond: () => boolean,
	timeoutMs = 10_000,
	what = "condition",
) {
	const end = performance.now() + timeoutMs;
	while (!cond()) {
		if (performance.now() > end)
			throw new Error(`timed out after ${timeoutMs} ms waiting for ${what}`);
		await new Promise((r) => setTimeout(r, 5));
	}
}
