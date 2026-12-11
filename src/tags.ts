import type { GitInfo } from "./git.ts";

export function isAutoTag(tag: string): boolean {
	return /^(harness|project|branch|worktree|model|machine):/.test(tag);
}

export function autoTags(harness: string, git: GitInfo): string[] {
	const tags = [`harness:${harness}`];
	if (git.project) tags.push(`project:${git.project}`);
	if (git.branch) tags.push(`branch:${git.branch}`);
	if (git.worktree) tags.push(`worktree:${git.worktree}`);
	return tags;
}

export function envTags(): string[] {
	return (process.env.PULSAR_TAGS ?? "")
		.split(/[\s,]+/)
		.map((t) => t.trim())
		.filter(Boolean);
}
