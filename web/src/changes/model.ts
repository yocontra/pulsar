import type {
	ChangeStatus,
	ChangesMode,
	ChangesSummary,
} from "../api/types.ts";

export const STATUS_LETTER: Record<ChangeStatus, string> = {
	modified: "M",
	added: "A",
	deleted: "D",
	renamed: "R",
	copied: "C",
	typechange: "T",
	conflicted: "U",
	untracked: "?",
};

export const STATUS_LABEL: Record<ChangeStatus, string> = {
	modified: "Modified",
	added: "Added",
	deleted: "Deleted",
	renamed: "Renamed",
	copied: "Copied",
	typechange: "Type changed",
	conflicted: "Conflict",
	untracked: "New, untracked",
};

export function splitPath(path: string): { dir: string; name: string } {
	const i = path.lastIndexOf("/");
	return i < 0
		? { dir: "", name: path }
		: { dir: path.slice(0, i + 1), name: path.slice(i + 1) };
}

export function unavailableText(s: ChangesSummary): string {
	switch (s.reason) {
		case "no_cwd":
			return "This agent has no working folder pulsar knows of.";
		case "not_a_repo":
			return "This agent's folder isn't in a git repository.";
		case "git_failed":
			return "Couldn't run git in this agent's folder.";
		case "unsupported":
			return "Update Pulsar on the agent's machine to see changes.";
		case "no_base":
			return "No default branch (main or master) to compare with.";
		default:
			return "Changes aren't available.";
	}
}

export const MODE_LABEL = {
	worktree: "Working tree",
	base: "Branch vs base",
} as const;

export const COMPARE = (["worktree", "base"] as const).map((value) => ({
	value,
	label: MODE_LABEL[value],
}));

export const branchText = (s: ChangesSummary): string =>
	s.branch ?? (s.head ? `Detached at ${s.head.slice(0, 7)}` : "No commits yet");

/** The text of a list with no files. */
export function emptyText(
	s: ChangesSummary,
	mode: ChangesMode,
	child: boolean,
	cursor?: string,
): string {
	if (child)
		return cursor || s.nextCursor
			? "No recorded edits in this part of the history."
			: "No recorded edits.";
	return mode === "base" && s.base
		? `No changes on ${s.branch ?? "this branch"} since ${s.base.ref}`
		: `No changes in ${s.branch ?? "this worktree"}`;
}
