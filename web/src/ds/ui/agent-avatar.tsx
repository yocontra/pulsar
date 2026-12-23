import { HARNESSES } from "../../../../src/harness-catalog/catalog.ts";
import { harnessUi } from "../../harnesses/index.ts";
import { cx as cn } from "../../lib/cx.ts";
import { STATUS_LABEL } from "../../lib/format.ts";

export type HarnessKey = (typeof HARNESSES)[number]["id"] | "gemini" | "other";
const harnessIds = new Map<string, HarnessKey>(
	HARNESSES.map(({ id }) => [id, id]),
);

export function harnessKey(harness: string | null | undefined): HarnessKey {
	const h = (harness ?? "").trim().toLowerCase();
	const exact = harnessIds.get(h);
	if (exact) return exact;
	if (h === "agy") return "antigravity";
	if (h.includes("claude")) return "claude";
	if (h.includes("codex")) return "codex";
	if (h.includes("opencode") || h === "oc") return "opencode";
	if (h.includes("omp")) return "omp";
	if (h === "pi" || h.startsWith("pi-") || h.startsWith("pi ")) return "pi";
	if (h.includes("cursor")) return "cursor";
	if (h.includes("gemini")) return "gemini";
	if (h.includes("vscode") || h.includes("vs code")) return "vscode";
	return "other";
}

export function harnessName(harness: string | null | undefined): string {
	const k = harnessKey(harness);
	if (harness === "cli") return "Terminal";
	return harnessUi(k === "other" ? harness : k).name ?? (harness || "Agent");
}

export function HarnessGlyph({
	harness,
	size = 16,
}: {
	harness: string | null | undefined;
	size?: number;
}) {
	const k = harnessKey(harness);
	const icon = k === "other" ? undefined : harnessUi(k).icon;
	if (!icon)
		return (
			<span className="ds-avatar-initial" aria-hidden="true">
				{(harness?.trim()[0] ?? "A").toUpperCase()}
			</span>
		);
	if ("symbol" in icon)
		return (
			<svg width={size} height={size} aria-hidden="true" data-mark={k}>
				<use href={`/harness-marks.svg#${icon.symbol}`} />
			</svg>
		);
	return (
		<svg
			width={size}
			height={size}
			viewBox={icon.viewBox}
			fill={icon.stroke ? "none" : "currentColor"}
			stroke={icon.stroke ? "currentColor" : undefined}
			strokeWidth={icon.stroke ? 2.2 : undefined}
			strokeLinecap="round"
			strokeLinejoin="round"
			fillRule={icon.evenOdd ? "evenodd" : undefined}
			aria-hidden="true"
			data-mark={k}
		>
			{icon.paths.map((d) => (
				<path key={d} d={d} />
			))}
		</svg>
	);
}

export type AvatarSize = "xs" | "sm" | "md" | "list" | "lg";
const PX: Record<AvatarSize, number> = {
	xs: 18,
	sm: 24,
	md: 32,
	list: 40,
	lg: 44,
};

export function AgentAvatar({
	harness,
	size = "md",
	status,
	label,
	className,
}: {
	harness: string | null | undefined;
	size?: AvatarSize;
	status?: keyof typeof STATUS_LABEL;
	label?: string;
	className?: string;
}) {
	const k = harnessKey(harness);
	const px = PX[size];
	return (
		<span
			className={cn("ds-avatar", `ds-avatar--${size}`, className)}
			data-harness={k}
			aria-hidden={label ? undefined : true}
			title={
				status
					? `${harnessName(harness)} · ${STATUS_LABEL[status]}`
					: harnessName(harness)
			}
		>
			{label && <span className="sr-only">{label}</span>}
			<HarnessGlyph harness={harness} size={Math.round(px * 0.56)} />
			{status && (
				<span className={`ds-avatar-status s-${status}`} aria-hidden="true" />
			)}
		</span>
	);
}
