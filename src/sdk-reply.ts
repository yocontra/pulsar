/** Reply parsing that the Node and browser clients share. No imports: it runs in a browser. */

/** The JSON value of `raw`, or `raw` when it is not JSON. */
export function jsonOr(raw: string): unknown {
	try {
		return JSON.parse(raw);
	} catch {
		return raw;
	}
}

/** The code and message of a failed reply. */
export function replyError(
	parsed: unknown,
	status: number,
	path: string,
): { code: string; message: string } {
	const error =
		parsed &&
		typeof parsed === "object" &&
		"error" in parsed &&
		parsed.error &&
		typeof parsed.error === "object"
			? (parsed.error as { code?: unknown; message?: unknown })
			: null;
	return {
		code: typeof error?.code === "string" ? error.code : `http_${status}`,
		message:
			typeof error?.message === "string"
				? error.message
				: `HTTP ${status} calling ${path}`,
	};
}
