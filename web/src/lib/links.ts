export function repoLink(repoUrl: string | null | undefined): string | null {
	if (!repoUrl || repoUrl.length > 500) return null;
	let u: URL;
	try {
		u = new URL(repoUrl);
	} catch {
		return null;
	}
	if (u.protocol !== "https:" && u.protocol !== "http:") return null;
	if (u.username || u.password) return null;
	return `${u.origin}${u.pathname.replace(/\/+$/, "")}`;
}

function isGitLab(url: string): boolean {
	return new URL(url).hostname.includes("gitlab");
}

export function prLink(
	repoUrl: string | null | undefined,
	n: string | number | null | undefined,
): string | null {
	const repo = repoLink(repoUrl);
	const num = String(n ?? "");
	if (!repo || !/^\d{1,9}$/.test(num)) return null;
	return isGitLab(repo)
		? `${repo}/-/merge_requests/${num}`
		: `${repo}/pull/${num}`;
}

export function branchLink(
	repoUrl: string | null | undefined,
	branch: string | null | undefined,
): string | null {
	const repo = repoLink(repoUrl);
	if (!repo || !branch) return null;
	return `${repo}${isGitLab(repo) ? "/-/tree/" : "/tree/"}${encodeURIComponent(branch)}`;
}

export function linkPrs(
	md: string,
	repoUrl: string | null | undefined,
): string {
	const repo = repoLink(repoUrl);
	if (!repo || !md.includes("#")) return md;
	const parts = md.split(
		/(```[\s\S]*?(?:```|$)|~~~[\s\S]*?(?:~~~|$)|`[^`\n]*`|!?\[[^\]\n]*\]\([^)\n]*\)|<?https?:\/\/[^\s)>]+>?)/,
	);
	return parts
		.map((p, i) =>
			i % 2
				? p
				: p.replace(
						/(^|[\s([,;:])#(\d{1,7})\b(?![\]\w])/g,
						(_m, pre: string, n: string) => `${pre}[#${n}](${prLink(repo, n)})`,
					),
		)
		.join("");
}
