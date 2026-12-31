import { ListItem } from "konsta/react";
import { BellRingIcon, GaugeIcon } from "lucide-react";
import { useId } from "react";
import { NoteRow, RowIcon, ToggleRow } from "../../mobile-ui/rows.tsx";
import { HELP, useLimitSettings } from "./Section.tsx";
import { ThresholdFields } from "./ThresholdFields.tsx";

export function PhoneSection() {
	const { settings, loaded, error, save, edit, disabled, hint } =
		useLimitSettings();
	const helpId = useId();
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
							disabled={disabled}
							helpId={helpId}
						/>
						<span
							id={helpId}
							className={edit.why ? "p-li-note is-alert" : "p-li-note"}
							role={edit.why ? "alert" : undefined}
						>
							{hint}
						</span>
					</div>
				}
			/>
			<NoteRow alert={Boolean(error)}>{error ?? HELP}</NoteRow>
		</>
	);
}
