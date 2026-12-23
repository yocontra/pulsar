export function newer(a: string, b: string): boolean {
	const parse = (v: string) => {
		const [core, pre] = v.split("-", 2);
		return {
			nums: (core ?? "").split(".").map((n) => Number(n) || 0),
			pre: pre ?? null,
		};
	};
	const x = parse(a);
	const y = parse(b);
	for (let i = 0; i < 3; i++) {
		const d = (x.nums[i] ?? 0) - (y.nums[i] ?? 0);
		if (d !== 0) return d > 0;
	}
	if (x.pre === y.pre) return false;
	if (x.pre === null) return true;
	if (y.pre === null) return false;
	return x.pre > y.pre;
}

export function versionSkew(
	machines: { name: string; version: string | null }[],
): { newest: string | null; upgrade: Map<string, string> } {
	let newest: string | null = null;
	for (const m of machines)
		if (m.version && (!newest || newer(m.version, newest))) newest = m.version;
	const upgrade = new Map<string, string>();
	if (newest)
		for (const m of machines)
			if (m.version && newer(newest, m.version))
				upgrade.set(
					m.name,
					`upgrade pulsar on ${m.name} (${m.version}; newest is ${newest})`,
				);
	return { newest, upgrade };
}
