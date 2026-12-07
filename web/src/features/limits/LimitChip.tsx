/**
 * The session header's limit note: shown only when the agent's harness is
 * past a warning threshold on its machine ("Weekly limit: 88%") or has hit
 * its limit. Opens the Usage page. With `handoff` (the agent is not working
 * and the operator can send), a reached limit also offers a handoff.
 */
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
	return (
		<>
			<button
				type="button"
				className={mobile ? "limit-chip is-phone" : "limit-chip"}
				data-level={levelOf(l, settings.thresholds)}
				data-testid="limit-chip"
				title={`${harnessName(l.harness)} · ${text}${reset ? ` · ${reset}` : ""}`}
				onClick={() => navigate({ view: "page", name: "usage" })}
			>
				<GaugeIcon aria-hidden="true" />
				<span>{mobile ? (l.reached ? "Limit" : `${pct}%`) : text}</span>
			</button>
			{nudge}
		</>
	);
}
