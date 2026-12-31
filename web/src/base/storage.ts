/** The storage of this tab. `null`, never `undefined`, when it is blocked. */
export function sessionStore(): Storage | null {
	try {
		return globalThis.sessionStorage ?? null;
	} catch {
		return null;
	}
}

function store(s?: Storage | null): Storage | null {
	if (s !== undefined) return s;
	try {
		return globalThis.localStorage ?? null;
	} catch {
		return null;
	}
}

export function readStorage(key: string, s?: Storage | null): string | null {
	try {
		return store(s)?.getItem(key) ?? null;
	} catch {
		return null;
	}
}

export function writeStorage(
	key: string,
	value: string | null,
	s?: Storage | null,
): void {
	try {
		const target = store(s);
		if (!target) return;
		if (value === null) target.removeItem(key);
		else target.setItem(key, value);
	} catch {}
}

export function removeStorage(key: string, s?: Storage | null): void {
	writeStorage(key, null, s);
}

export function readJsonStorage<T>(
	key: string,
	fallback: T,
	s?: Storage | null,
): T {
	const raw = readStorage(key, s);
	if (!raw) return fallback;
	try {
		return JSON.parse(raw) as T;
	} catch {
		return fallback;
	}
}

export function writeJsonStorage(
	key: string,
	value: unknown,
	s?: Storage | null,
): void {
	try {
		writeStorage(key, JSON.stringify(value), s);
	} catch {}
}
