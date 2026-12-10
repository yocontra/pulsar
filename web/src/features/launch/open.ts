import { navigate } from "../../lib/router.ts";

export interface DraftSeed {
	workspace?: "current" | "worktree";
	prompt?: string;
	branch?: string;
	issueKey?: string;
}

const SEED_PREFIX = "pulsar:draft-seed:";

/** Reads and clears a one-time seed payload written by `openDraft`. */
export function consumeDraftSeed(seed: string | undefined): DraftSeed | null {
	if (!seed) return null;
	try {
		const raw = sessionStorage.getItem(`${SEED_PREFIX}${seed}`);
		if (!raw) return null;
		sessionStorage.removeItem(`${SEED_PREFIX}${seed}`);
		return JSON.parse(raw) as DraftSeed;
	} catch {
		return null;
	}
}

/** Opens the new-agent draft (optionally on a machine, in a project, with a worktree/prompt seed). */
export function openDraft(
	p: {
		machine?: string;
		project?: string;
		cwd?: string;
	} & DraftSeed = {},
) {
	const params: Record<string, string> = {};
	if (p.machine) params.machine = p.machine;
	if (p.project) params.project = p.project;
	if (p.cwd) params.cwd = p.cwd;
	if (p.workspace || p.prompt || p.branch || p.issueKey) {
		const id = Math.random().toString(36).slice(2, 10);
		try {
			sessionStorage.setItem(
				`${SEED_PREFIX}${id}`,
				JSON.stringify({
					...(p.workspace ? { workspace: p.workspace } : {}),
					...(p.prompt ? { prompt: p.prompt } : {}),
					...(p.branch ? { branch: p.branch } : {}),
					...(p.issueKey ? { issueKey: p.issueKey } : {}),
				}),
			);
			params.seed = id;
		} catch {}
	}
	navigate({ view: "page", name: "new", params });
}
