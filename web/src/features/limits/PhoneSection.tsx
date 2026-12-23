import { ListItem } from "konsta/react";
import { BellRingIcon, GaugeIcon } from "lucide-react";
import { useId } from "react";
import { NoteRow, RowIcon, ToggleRow } from "../../mobile/ui/rows.tsx";
import { HELP, useSettings } from "./Section.tsx";
import { ThresholdFields, useThresholdEdit } from "./ThresholdFields.tsx";
import { OFF_HELP, THRESHOLD_HELP } from "./thresholds.ts";

export function PhoneSection() {
	const { settings, loaded, error, save } = useSettings();
	const edit = useThresholdEdit(
		settings.thresholds,
		(thresholds) => void save({ thresholds }),
	);
	const helpId = useId();
	const off = loaded && !settings.enabled;
	return (
		<>
			<ToggleRow
				icon={
					<RowIcon tone="red">
						<BellRingIcon />
					</RowIcon>
				}
				title="Usage limit warnings"
				checked={settings.enabled}
				disabled={!loaded}
				onChange={(on) => void save({ enabled: on })}
				setting="usage-limits"
			/>
			<ListItem
				data-setting="usage-limit-thresholds"
				media={
					<RowIcon tone="blue">
						<GaugeIcon />
					</RowIcon>
				}
				strongTitle={false}
				title={
					<div className="limits-th-row">
						<span>Warn at</span>
						<ThresholdFields
							values={settings.thresholds}
							edit={edit}
							disabled={!loaded || !settings.enabled}
							helpId={helpId}
						/>
						<span
							id={helpId}
							className={edit.why ? "p-li-note is-alert" : "p-li-note"}
							role={edit.why ? "alert" : undefined}
						>
							{edit.why ?? (off ? OFF_HELP : THRESHOLD_HELP)}
						</span>
					</div>
				}
			/>
			<NoteRow alert={Boolean(error)}>{error ?? HELP}</NoteRow>
		</>
	);
}
