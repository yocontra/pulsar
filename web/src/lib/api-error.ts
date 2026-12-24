// The one place that turns a thrown value into user text. It never returns
// the error's own message: daemon text, codes and stack text stay out of the UI.
// The one exception is `said`: reasons the daemon writes for the person.

interface ApiErrorLike {
	kind: "offline" | "daemon-down" | "forbidden" | "http";
	status: number;
	code?: string;
	// `said`: the daemon wrote `error.message` as a sentence for the person.
	body?: { error?: { message?: unknown }; said?: unknown } | null;
}

// Error codes whose message is a sentence the daemon wrote for the person
// ("Push the branch first."), and the start that message must have.
const SAID: Record<string, RegExp> = {
	git_refused: /^/,
	failed_precondition: /^/,
	git_failed: /^Push rejected\b/,
};
const SAID_MAX = 200;

/** The daemon's own reason, on one line, without credentials. */
function said(api: ApiErrorLike): string | null {
	const starts =
		api.body?.said === true ? /^/ : api.code ? SAID[api.code] : undefined;
	const raw = api.body?.error?.message;
	if (!starts || typeof raw !== "string") return null;
	let text = raw
		.replace(/\s+/g, " ")
		.trim()
		.replace(/\b([a-z][a-z0-9+.-]*:\/\/)[^\s/@]+@/gi, "$1")
		.replace(/\b(?:gh[pousr]_|github_pat_)\w+/g, "…");
	if (!text || !starts.test(text)) return null;
	if (text.length > SAID_MAX)
		text = `${text.slice(0, SAID_MAX - 1).trimEnd()}…`;
	return /[.!?…]$/.test(text) ? text : `${text}.`;
}

function asApiError(err: unknown): ApiErrorLike | null {
	if (!(err instanceof Error)) return null;
	const e = err as Partial<ApiErrorLike>;
	return typeof e.kind === "string" && typeof e.status === "number"
		? (e as ApiErrorLike)
		: null;
}

function reason(err: unknown): string {
	const api = asApiError(err);
	if (api) {
		if (api.kind === "offline") return "This device is offline.";
		if (api.kind === "daemon-down")
			return "Pulsar is not running or cannot be reached.";
		if (api.body?.said === true) {
			const text = said(api);
			if (text) return text;
		}
		if (api.kind === "forbidden" || api.status === 401 || api.status === 403)
			return "You do not have permission to do this.";
		if (api.code === "unreachable") return "That machine cannot be reached.";
		const text = said(api);
		if (text) return text;
		if (api.code === "git_failed") return "Git did not finish the command.";
		if (api.status === 404) return "It is not there any more.";
		if (api.status === 409)
			return "It changed while you worked. Refresh and try again.";
		if (api.status === 413) return "It is too large.";
		if (api.status === 429)
			return "Too many requests. Wait a moment, then try again.";
		if (api.status === 408 || api.status === 504)
			return "It took too long. Try again.";
		if (api.status >= 500) return "Pulsar had a problem. Try again.";
		if (api.status === 400 || api.status === 422)
			return "Pulsar did not accept the request.";
		return "Try again.";
	}
	const name = (err as { name?: unknown } | null)?.name;
	if (name === "AbortError" || name === "TimeoutError")
		return "It took too long. Try again.";
	if (err instanceof TypeError) return "Check the connection, then try again.";
	return "Try again.";
}

/**
 * Plain text for a failed action. `what` completes "Couldn't …":
 * `apiErrorText(err, "load schedules")` → "Couldn't load schedules. Pulsar is
 * not running or cannot be reached."
 */
export function apiErrorText(err: unknown, what: string): string {
	return `Couldn't ${what.trim().replace(/[.!]+$/, "")}. ${reason(err)}`;
}
