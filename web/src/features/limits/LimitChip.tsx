import { GaugeIcon } from "lucide-react";
import { harnessName } from "../../ds/index.ts";
import { navigate } from "../../lib/router.ts";
import { useAgentUsage } from "../../usage/data.ts";
import LimitNudge from "../handoff/LimitNudge.tsx";
import {
	DEFAULT_SETTINGS,
	levelOf,
	resetText,
	useLimits,
	worst,
} from "./model.ts";
import "./limits.css";

export default function LimitChip({
	agentId,
	mobile,
	handoff = false,
}: {
	agentId: string;
	mobile: boolean;
	handoff?: boolean;
}) {
	const u = useAgentUsage(agentId);
	const settings = useLimits().data?.settings ?? DEFAULT_SETTINGS;
	const l = worst(u.data?.limits ?? [], settings.thresholds);
	const nudge = handoff ? (
		<LimitNudge agentId={agentId} busy={false} mobile={mobile} />
	) : null;
	if (!l) return nudge;
	const pct = Math.round(l.usedPercent ?? 0);
	const text = l.reached
		? `${l.label} limit reached`
		: `${l.label} limit: ${pct}%`;
	const reset = resetText(l.resetsAt);
	const full = `${harnessName(l.harness)} · ${text}${reset ? ` · ${reset}` : ""}`;
	return (
		<>
			<button
				type="button"
				className={mobile ? "limit-chip is-phone" : "limit-chip"}
				data-level={levelOf(l, settings.thresholds)}
				data-testid="limit-chip"
				title={full}
				aria-label={`${full}. Open usage`}
				onClick={() => navigate({ view: "page", name: "usage" })}
			>
				<GaugeIcon aria-hidden="true" />
				<span>
					{mobile
						? l.reached
							? `${l.label} limit`
							: `${l.label} ${pct}%`
						: text}
				</span>
			</button>
			{nudge}
		</>
	);
}
