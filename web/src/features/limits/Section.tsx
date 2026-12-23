import { useId, useState } from "react";
import { api } from "../../api/client.ts";
import type { LimitSettings } from "../../api/types.ts";
import { queryClient } from "../../data/hooks.ts";
import { apiErrorText } from "../../ds/index.ts";
import { SetCard, SetRow, SetSwitch } from "../../settings/kit.tsx";
import { DEFAULT_SETTINGS, limitsKey, useLimits } from "./model.ts";
import { ThresholdFields, useThresholdEdit } from "./ThresholdFields.tsx";
import { OFF_HELP, THRESHOLD_HELP } from "./thresholds.ts";

export const HELP =
	"Pulsar notifies you when a limit passes one of these percentages or is reached, one time for each limit period. Codex, Claude Code, Google Antigravity and OpenCode Go report percentages; Pi and OMP only report a reached limit.";

export function useSettings() {
	const q = useLimits();
	const settings = q.data?.settings ?? DEFAULT_SETTINGS;
	const [error, setError] = useState<string | null>(null);
	const save = async (change: Partial<LimitSettings>) => {
		setError(null);
		try {
			const r = await api.setUsageLimits(change);
			queryClient.setQueryData(limitsKey, r);
			return true;
		} catch (e) {
			setError(apiErrorText(e, "save the usage limit setting"));
			return false;
		}
	};
	return { settings, loaded: Boolean(q.data), error, save };
}

export function DesktopSection() {
	const { settings, loaded, error, save } = useSettings();
	const edit = useThresholdEdit(
		settings.thresholds,
		(thresholds) => void save({ thresholds }),
	);
	const helpId = useId();
	const off = loaded && !settings.enabled;
	return (
		<SetCard section="usage-limits">
			<SetRow
				label="Usage limit warnings"
				help={error ?? HELP}
				alert={Boolean(error)}
			>
				<SetSwitch
					label="Usage limit warnings"
					checked={settings.enabled}
					disabled={!loaded}
					onChange={(on) => void save({ enabled: on })}
				/>
			</SetRow>
			<SetRow
				label="Warn at"
				helpId={helpId}
				help={edit.why ?? (off ? OFF_HELP : THRESHOLD_HELP)}
				alert={Boolean(edit.why)}
			>
				<ThresholdFields
					values={settings.thresholds}
					edit={edit}
					disabled={!loaded || !settings.enabled}
					helpId={helpId}
				/>
			</SetRow>
		</SetCard>
	);
}
