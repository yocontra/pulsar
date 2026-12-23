import { BellRingIcon, GaugeIcon } from "lucide-react";
import { showActions } from "../../mobile/ui/actions.ts";
import { LinkRow, NoteRow, RowIcon, ToggleRow } from "../../mobile/ui/rows.tsx";
import { HELP, OFF_HELP, PRESETS, show, useSettings } from "./Section.tsx";
import "./limits.css";

export function PhoneSection() {
	const { settings, loaded, error, save } = useSettings();
	const edit = async () => {
		const now = settings.thresholds.join();
		const custom = !PRESETS.some((t) => t.join() === now);
		await showActions({
			header: "Warn at",
			subHeader: "You can set other percentages in Settings on a computer.",
			buttons: [
				...PRESETS.map((t) => ({
					text: show(t),
					selected: t.join() === now,
					handler: () => void save({ thresholds: t }),
				})),
				...(custom
					? [{ text: `Custom (${show(settings.thresholds)})`, selected: true }]
					: []),
				{ text: "Cancel", role: "cancel" },
			],
		});
	};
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
			<LinkRow
				icon={
					<RowIcon tone="blue">
						<GaugeIcon />
					</RowIcon>
				}
				title="Warn at"
				after={show(settings.thresholds)}
				disabled={!loaded || !settings.enabled}
				why={loaded && !settings.enabled ? OFF_HELP : undefined}
				onClick={() => void edit()}
				setting="usage-limit-thresholds"
			/>
			<NoteRow alert={Boolean(error)}>{error ?? HELP}</NoteRow>
		</>
	);
}
