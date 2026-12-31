export const REDACTED = "[redacted]";

const PATTERNS: RegExp[] = [
	/-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----[\s\S]*?(?:-----END [A-Z0-9 ]*PRIVATE KEY-----|$)/g,
	/\b(?:sk|rk|pk)-(?:ant-|proj-|live-|test-)?[A-Za-z0-9_-]{16,}/g,
	/\b(?:ghp|gho|ghu|ghs|ghr)_[A-Za-z0-9]{20,}/g,
	/\bgithub_pat_[A-Za-z0-9_]{20,}/g,
	/\bglpat-[A-Za-z0-9_-]{20,}/g,
	/\bxox[abpors]-[A-Za-z0-9-]{10,}/g,
	/\b(?:AKIA|ASIA)[A-Z0-9]{16}\b/g,
	/\bAIza[A-Za-z0-9_-]{35}\b/g,
	/\bnpm_[A-Za-z0-9]{36}\b/g,
	/\b(?:sk|pk|rk)_(?:live|test)_[A-Za-z0-9]{16,}/g,
	/\beyJ[A-Za-z0-9_-]{8,}\.eyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}/g,
	/(?<=\bbearer\s+)[A-Za-z0-9._~+/-]{16,}=*/gi,
	/(?<=\bauthorization["']?\s*[:=]\s*["']?basic\s+)[A-Za-z0-9+/]{8,}={0,2}/gi,
	/(?<=\b[a-z][a-z0-9+.-]*:\/\/[^\s:/@]*:)[^\s@/]+(?=@)/gi,
];

const ASSIGNMENT =
	/(?<![A-Za-z])((?:password|passwd|pwd|secret|token|api[_-]?key|access[_-]?key|private[_-]?key|client[_-]?secret)[A-Za-z0-9_-]*["']?\s*[:=]\s*["']?)([^\s"',;]{8,})/gi;

// The same names after a prefix: dbPassword, accessToken, PGPASSWORD. No other
// word may follow, so maxTokens stays.
const JOINED =
	/((?:(?<=[a-z0-9])(?:Password|Passwd|Pwd|Secret|Token|ApiKey|AccessKey|PrivateKey)|(?<=[A-Z0-9])(?:PASSWORD|PASSWD|SECRET|TOKEN|APIKEY))[0-9_]*["']?\s*[:=]\s*["']?)([^\s"',;]{8,})/g;

export function redactSecrets(text: string): string {
	let out = text;
	for (const p of PATTERNS) out = out.replace(p, REDACTED);
	for (const p of [ASSIGNMENT, JOINED])
		out = out.replace(p, (_, key: string) => `${key}${REDACTED}`);
	return out;
}
