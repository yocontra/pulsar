import { openDraft } from "../features/launch/open.ts";
import { navigate } from "./router.ts";
import { toast } from "./toast.ts";

export const DEEPLINK_STORAGE_KEY = "pulsar:deeplink:v1";
export const MAX_DEEPLINK_PROMPT = 8000;

export type ParsedPromptDeepLink =
	| {
			kind: "new";
			prompt: string;
			machine?: string;
			project?: string;
			workspace?: "current" | "worktree";
	  }
	| {
			kind: "agent";
			agentId: string;
			key: string;
			prompt: string;
	  }
	| {
			kind: "selector";
			selector: string;
			key: string;
			prompt: string;
	  };

export interface StoredDeepLink {
	key: string;
	agentId?: string;
	selector?: string;
	prompt: string;
}

const STRIP_PARAMS = [
	"prompt",
	"agent",
	"to",
	"new",
	"project",
	"machine",
	"workspace",
] as const;

export function sanitizeDeepLinkPrompt(
	raw: string | null | undefined,
): string | null {
	if (typeof raw !== "string") return null;
	const cleaned = raw.replaceAll("\0", "").trim();
	if (!cleaned) return null;
	return cleaned.slice(0, MAX_DEEPLINK_PROMPT);
}

export function parsePromptDeepLink(
	search: string,
	hash: string,
): ParsedPromptDeepLink | null {
	const searchParams = new URLSearchParams(
		search.startsWith("?") ? search : search ? `?${search}` : "",
	);
	const rawHash = hash.replace(/^#/, "");
	const [hashPath = "", hashQs = ""] = rawHash.split("?");
	const hashParams = new URLSearchParams(hashQs);

	const param = (name: string) =>
		searchParams.get(name) ?? hashParams.get(name);
	const prompt = sanitizeDeepLinkPrompt(param("prompt"));
	if (!prompt) return null;

	const isNew =
		param("new") === "1" ||
		param("new") === "true" ||
		Boolean(param("project"));
	if (isNew) {
		const ws = param("workspace");
		return {
			kind: "new",
			prompt,
			...(param("machine") ? { machine: param("machine")! } : {}),
			...(param("project") ? { project: param("project")! } : {}),
			...(ws === "worktree" || ws === "current" ? { workspace: ws } : {}),
		};
	}

	const hParts = hashPath.split("/").filter(Boolean);
	let hashAgent: string | null = null;
	if ((hParts[0] === "a" || hParts[0] === "s") && hParts[1]) {
		try {
			hashAgent = decodeURIComponent(hParts.slice(1).join("/"));
		} catch {
			hashAgent = null;
		}
	}
	const agentId = param("agent")?.trim() || hashAgent;
	if (agentId) {
		return {
			kind: "agent",
			agentId,
			key: `agent:${agentId}`,
			prompt,
		};
	}

	const selector =
		param("to")?.trim() ||
		(hParts[0] === "broadcast" ? hashParams.get("s")?.trim() : null) ||
		"*";
	return {
		kind: "selector",
		selector,
		key: `selector:${selector}`,
		prompt,
	};
}

export function stripDeepLinkUrl(urlHref: string): string {
	const u = new URL(urlHref, "http://localhost");
	for (const k of STRIP_PARAMS) u.searchParams.delete(k);
	if (u.hash.includes("?")) {
		const [path = "", qs = ""] = u.hash.slice(1).split("?");
		const hp = new URLSearchParams(qs);
		hp.delete("prompt");
		const nextQs = hp.toString();
		u.hash = nextQs ? `#${path}?${nextQs}` : `#${path}`;
	}
	return `${u.pathname}${u.search}${u.hash}`;
}

/**
 * Safely prefills an operator draft from URL deep-link parameters (`?prompt=...`).
 * Never auto-sends, never auto-launches, and strips URL parameters after staging.
 */
export function consumeUrlDeepLink(): boolean {
	if (typeof location === "undefined") return false;
	const parsed = parsePromptDeepLink(location.search, location.hash);
	if (!parsed) return false;

	try {
		const cleaned = stripDeepLinkUrl(location.href);
		history.replaceState(history.state, "", cleaned);
	} catch {}

	if (parsed.kind === "new") {
		openDraft({
			prompt: parsed.prompt,
			...(parsed.machine ? { machine: parsed.machine } : {}),
			...(parsed.project ? { project: parsed.project } : {}),
			...(parsed.workspace ? { workspace: parsed.workspace } : {}),
		});
		void toast("Prompt prefilled from link — review before launching", {
			tone: "info",
		});
		return true;
	}

	const payload: StoredDeepLink =
		parsed.kind === "agent"
			? {
					key: parsed.key,
					agentId: parsed.agentId,
					prompt: parsed.prompt,
				}
			: {
					key: parsed.key,
					selector: parsed.selector,
					prompt: parsed.prompt,
				};

	try {
		sessionStorage.setItem(DEEPLINK_STORAGE_KEY, JSON.stringify(payload));
	} catch {}

	if (parsed.kind === "agent") {
		navigate({ view: "agent", id: parsed.agentId });
	} else {
		navigate({ view: "broadcast", selector: parsed.selector });
	}
	if (typeof window !== "undefined") {
		window.dispatchEvent(new Event("pulsar:deeplink"));
	}
	return true;
}

/** Reads and consumes a staged prompt deep link matching this composer/builder target. */
export function takePendingDeepLink(match: {
	keys?: string[];
	agentId?: string | null;
	selector?: string | null;
}): string | null {
	try {
		const raw = sessionStorage.getItem(DEEPLINK_STORAGE_KEY);
		if (!raw) return null;
		const parsed = JSON.parse(raw) as Partial<StoredDeepLink> | null;
		if (!parsed || typeof parsed.prompt !== "string") return null;
		const matches =
			(typeof parsed.key === "string" && match.keys?.includes(parsed.key)) ||
			(typeof parsed.agentId === "string" &&
				Boolean(match.agentId) &&
				parsed.agentId === match.agentId) ||
			(typeof parsed.selector === "string" &&
				Boolean(match.selector) &&
				parsed.selector === match.selector);
		if (!matches) return null;
		sessionStorage.removeItem(DEEPLINK_STORAGE_KEY);
		return parsed.prompt;
	} catch {
		return null;
	}
}

/** Applies any staged deep link matching `match` immediately and on future events. */
export function subscribeDeepLink(
	match: Parameters<typeof takePendingDeepLink>[0],
	onPrompt: (prompt: string) => void,
): () => void {
	const apply = () => {
		const staged = takePendingDeepLink(match);
		if (staged) onPrompt(staged);
	};
	apply();
	addEventListener("pulsar:deeplink", apply);
	return () => removeEventListener("pulsar:deeplink", apply);
}
