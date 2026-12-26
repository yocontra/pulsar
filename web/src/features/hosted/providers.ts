import type { HostedProvider } from "../../../../src/hosted/wire.ts";

export const providers = {
	copilot: {
		name: "GitHub Copilot",
		origin: "https://github.com",
		canFollowUp: false,
	},
	codex: {
		name: "Codex Cloud",
		origin: "https://chatgpt.com",
		canFollowUp: false,
	},
	cursor: {
		name: "Cursor Cloud",
		origin: "https://cursor.com",
		canFollowUp: true,
	},
	"claude-managed": {
		name: "Claude Managed Agents",
		origin: null,
		canFollowUp: true,
	},
} satisfies Record<
	HostedProvider,
	{ name: string; origin: string | null; canFollowUp: boolean }
>;

export function taskUrl(
	url: string | null | undefined,
	provider: HostedProvider,
) {
	const origin = providers[provider].origin;
	if (!url || !origin) return;
	try {
		const u = new URL(url);
		if (u.origin === origin && !u.username && !u.password)
			return `${u.origin}${u.pathname}`;
	} catch {}
}
