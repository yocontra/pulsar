import { useEffect, useId, useState } from "react";
import { api } from "../../api/client.ts";
import type { LimitSettings } from "../../api/types.ts";
import { queryClient } from "../../data/hooks.ts";
import { apiErrorText } from "../../ds/index.ts";
import { SetCard, SetRow, SetSwitch } from "../../settings/kit.tsx";
import {
	DEFAULT_SETTINGS,
	limitsKey,
	parseThresholds,
	useLimits,
} from "./model.ts";

export const HELP =
	"Pulsar notifies you when a limit passes one of these percentages or is reached, one time for each limit period. Codex, Claude Code, Google Antigravity and OpenCode Go report percentages; Pi and OMP only report a reached limit.";
export const THRESHOLD_HELP = "Up to 3 values from 1 to 99, like 80, 95.";
export const OFF_HELP = "Turn on usage limit warnings to change this.";

export const show = (t: number[]) => t.map((n) => `${n}%`).join(", ");

export const PRESETS = [[80, 95], [50, 80, 95], [70, 90], [90]];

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
	return { settings, loaded: Boolean(q.data), error, setError, save };
}

export function DesktopSection() {
	const { settings, loaded, error, setError, save } = useSettings();
	const [text, setText] = useState(settings.thresholds.join(", "));
	useEffect(() => setText(settings.thresholds.join(", ")), [settings]);
	const commit = () => {
		const t = parseThresholds(text);
		if (!t) {
			setError(THRESHOLD_HELP);
			return;
		}
		if (t.join() !== settings.thresholds.join()) void save({ thresholds: t });
		else setError(null);
	};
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
				help={off ? OFF_HELP : THRESHOLD_HELP}
			>
				<input
					className="ds-input !w-32 flex-none"
					aria-label="Warn at these percentages"
					aria-describedby={helpId}
					inputMode="numeric"
					value={text}
					disabled={!loaded || !settings.enabled}
					onChange={(e) =>
						// Only numbers and their separators can be typed.
						setText(e.currentTarget.value.replace(/[^\d,%\s]/g, ""))
					}
					onBlur={commit}
					onKeyDown={(e) => {
						if (e.key === "Enter") commit();
					}}
				/>
			</SetRow>
		</SetCard>
	);
}
