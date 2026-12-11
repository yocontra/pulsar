export const VIBE_CHILD_ID = /^child-[a-f0-9]{24}$/;

export function vibeAgentPath(raw: unknown): string | undefined {
	if (
		typeof raw !== "string" ||
		!/^\/root\/[^/\p{Cc}]{1,160}$/u.test(raw) ||
		raw === "/root/." ||
		raw === "/root/.."
	)
		return;
	return raw;
}
