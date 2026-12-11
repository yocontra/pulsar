const MAX_REPO_URL = 500;

const HOST =
	/^[a-z0-9](?:[a-z0-9-]*[a-z0-9])?(?:\.[a-z0-9](?:[a-z0-9-]*[a-z0-9])?)*$/;
const SEGMENT = /^[A-Za-z0-9._~-]+$/;
const SCHEMES = new Set([
	"https:",
	"http:",
	"ssh:",
	"git:",
	"git+ssh:",
	"ssh+git:",
]);

function repoPath(path: string): string | null {
	const parts = path.replace(/\/+$/, "").split("/");
	const last = parts.length - 1;
	parts[last] = (parts[last] ?? "").replace(/\.git$/i, "");
	if (parts.length < 2) return null;
	for (const p of parts)
		if (!p || p === "." || p === ".." || !SEGMENT.test(p)) return null;
	return parts.join("/");
}

export function remoteWebUrl(raw: string | null | undefined): string | null {
	const s = raw?.trim();
	if (!s || s.length > 1000 || /[\s\\]/.test(s)) return null;
	let host: string;
	let port = "";
	let path: string;
	let scheme = "https:";
	if (/^[a-z][a-z0-9+.-]*:\/\//i.test(s)) {
		let u: URL;
		try {
			u = new URL(s);
		} catch {
			return null;
		}
		if (!SCHEMES.has(u.protocol)) return null;
		host = u.hostname.toLowerCase();
		if (u.protocol === "http:" || u.protocol === "https:") {
			scheme = u.protocol;
			port = u.port ? `:${u.port}` : "";
		}
		path = u.pathname.replace(/^\/+/, "");
	} else {
		const m = /^(?:[^@/:]+@)?([^@/:]+):([^/].*)$/.exec(s);
		if (!m || (m[1] ?? "").length < 2) return null;
		host = (m[1] as string).toLowerCase();
		path = m[2] as string;
	}
	if (!HOST.test(host)) return null;
	const repo = repoPath(path);
	if (!repo) return null;
	const url = `${scheme}//${host}${port}/${repo}`;
	return url.length <= MAX_REPO_URL ? url : null;
}

export function cleanRepoUrl(v: unknown): string | null {
	if (typeof v !== "string" || !v || v.length > MAX_REPO_URL) return null;
	for (let i = 0; i < v.length; i++) {
		const c = v.charCodeAt(i);
		if (c < 0x21 || c === 0x7f || c === 0x5c) return null;
	}
	let u: URL;
	try {
		u = new URL(v);
	} catch {
		return null;
	}
	if (u.protocol !== "https:" && u.protocol !== "http:") return null;
	if (u.username || u.password || u.search || u.hash || v.includes("@"))
		return null;
	if (!HOST.test(u.hostname)) return null;
	return u.href.replace(/\/$/, "");
}
