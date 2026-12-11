import { execText } from "./exec.ts";
import { remoteWebUrl } from "./repo-url.ts";

function git(cwd: string, args: string[]): Promise<string | null> {
	return execText("git", ["-C", cwd, ...args], { timeoutMs: 4000 });
}

export function githubSlug(url: string | null): string | null {
	if (!url) return null;
	const m = /github\.com[:/]([^/\s]+)\/([^/\s]+?)(?:\.git)?\/?$/i.exec(
		url.trim(),
	);
	return m ? `${m[1]}/${m[2]}`.toLowerCase() : null;
}

async function pushRemoteUrl(cwd: string): Promise<string | null> {
	const branch = await git(cwd, ["symbolic-ref", "--short", "-q", "HEAD"]);
	const remote =
		(branch && (await git(cwd, ["config", `branch.${branch}.pushRemote`]))) ||
		(branch && (await git(cwd, ["config", `branch.${branch}.remote`]))) ||
		"origin";
	return git(cwd, ["remote", "get-url", "--push", remote]);
}

export async function repoOf(
	cwd: string,
): Promise<{ slug: string | null; url: string | null }> {
	const remote = await pushRemoteUrl(cwd);
	return { slug: githubSlug(remote), url: remoteWebUrl(remote) };
}

export async function repoSlug(cwd: string): Promise<string | null> {
	return githubSlug(await pushRemoteUrl(cwd));
}

export async function prFromRefs(cwd: string): Promise<number | null> {
	const tip = await git(cwd, ["rev-parse", "-q", "--verify", "HEAD"]);
	if (!tip) return null;
	const refs =
		(await git(cwd, [
			"for-each-ref",
			"--format=%(objectname) %(refname)",
			"refs/pull",
			"refs/remotes",
		])) ?? "";
	for (const line of refs.split("\n")) {
		const [sha, ref] = line.split(" ");
		if (sha !== tip || !ref) continue;
		const n =
			/refs\/pull\/(\d+)\/head$/.exec(ref)?.[1] ??
			/\/pr\/(\d+)$/.exec(ref)?.[1];
		if (n) return Number(n);
	}
	return null;
}

export function prFromText(text: string, slug: string | null): number | null {
	if (!text || !slug) return null;
	const esc = slug.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
	const link = new RegExp(
		`"prRepository"\\s*:\\s*"${esc}"[^}]*?"prNumber"\\s*:\\s*(\\d+)`,
		"gi",
	);
	let found: string | null = null;
	for (let m = link.exec(text); m; m = link.exec(text)) found = m[1] ?? found;
	if (found) return Number(found);
	const url = new RegExp(`github\\.com/${esc}/pull/(\\d+)`, "gi");
	for (let m = url.exec(text); m; m = url.exec(text)) found = m[1] ?? found;
	return found ? Number(found) : null;
}
