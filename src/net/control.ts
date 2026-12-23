import type { TailscaleRunner } from "./identity.ts";

export interface ControlPlane {
	kind: "tailscale" | "custom";
	url: string | null;
}

function tailscaleHosted(host: string): boolean {
	const h = host.toLowerCase();
	return h === "tailscale.com" || h.endsWith(".tailscale.com");
}

export function classifyControlUrl(
	url: string | null | undefined,
): ControlPlane {
	const u = (url ?? "").trim();
	if (!u) return { kind: "tailscale", url: null };
	try {
		const host = new URL(u).hostname;
		return { kind: tailscaleHosted(host) ? "tailscale" : "custom", url: u };
	} catch {
		return { kind: "custom", url: u };
	}
}

export function controlFromSuffix(
	suffix: string | null | undefined,
): ControlPlane {
	const s = (suffix ?? "").toLowerCase().replace(/\.$/, "");
	const hosted = s === "ts.net" || s.endsWith(".ts.net");
	return { kind: hosted || !s ? "tailscale" : "custom", url: null };
}

export async function readControlPlane(
	run: TailscaleRunner,
	suffix: string | null,
): Promise<ControlPlane> {
	const r = await run(["debug", "prefs"], 3000);
	if (r.ok) {
		try {
			const prefs = JSON.parse(r.stdout) as { ControlURL?: unknown };
			if (typeof prefs.ControlURL === "string")
				return classifyControlUrl(prefs.ControlURL);
		} catch {}
	}
	return controlFromSuffix(suffix);
}

export function controlLabel(c: ControlPlane): string {
	if (c.kind === "tailscale") return "tailscale.com";
	if (!c.url) return "a self-hosted control server";
	try {
		return `self-hosted (${new URL(c.url).host})`;
	} catch {
		return `self-hosted (${c.url})`;
	}
}
